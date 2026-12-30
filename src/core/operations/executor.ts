import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import nodeFs from "node:fs/promises";
import type {
  JournalErrorInfo,
  JournalRecord,
  OperationExecutionResult,
  OperationItemPlan,
  OperationKind,
  OperationPlan,
  OperationState,
  RecoveryReport,
} from "../../shared/contracts/operations.js";
import type { SupportedOs } from "../../shared/os.js";
import {
  computeTreeDigest,
  SCAN_DIGEST_EXCLUDED_DIR_NAMES,
  SCAN_DIGEST_EXCLUDED_FILE_NAMES,
} from "../identity/tree-digest.js";
import { isPathInside, pathModuleFor } from "../paths.js";
import { hasPermission, type PermissionPolicy } from "../policy/permissions.js";
import type { FileLockOptions } from "../storage/atomic.js";
import {
  resolveLiveBoundaries,
  verifyPathWithinBoundaries,
  type BoundarySet,
} from "../storage/boundary.js";
import {
  ALLOWED_TRANSITIONS,
  JournalError,
  JournalSuspendedError,
  JournalTransitionError,
  type OperationJournal,
  type TransitionOptions,
} from "./journal.js";
import {
  describeOperationBlocker,
  isLinkType,
  permissionForOperation,
  verifyPlanIntegrity,
} from "./planner.js";
import { preflightPlan } from "./preflight.js";

/** Every filesystem call that changes or inspects a target; replaceable in tests. */
export interface OperationFs {
  lstat(entryPath: string): Promise<Stats>;
  realpath(entryPath: string): Promise<string>;
  readlink(linkPath: string): Promise<string>;
  access(entryPath: string, mode: number): Promise<void>;
  mkdir(dirPath: string, opts: { recursive: true; mode: number }): Promise<unknown>;
  rename(from: string, to: string): Promise<void>;
  /** The type only matters on Windows. */
  symlink(target: string, linkPath: string, type: "dir" | "junction"): Promise<void>;
  unlink(linkPath: string): Promise<void>;
  rmdir(dirPath: string): Promise<void>;
}

export const nodeOperationFs: OperationFs = {
  lstat: (entryPath) => nodeFs.lstat(entryPath),
  realpath: (entryPath) => nodeFs.realpath(entryPath),
  readlink: (linkPath) => nodeFs.readlink(linkPath),
  access: (entryPath, mode) => nodeFs.access(entryPath, mode),
  mkdir: (dirPath, opts) => nodeFs.mkdir(dirPath, opts),
  rename: (from, to) => nodeFs.rename(from, to),
  symlink: (target, linkPath, type) => nodeFs.symlink(target, linkPath, type),
  unlink: (linkPath) => nodeFs.unlink(linkPath),
  rmdir: (dirPath) => nodeFs.rmdir(dirPath),
};

export interface OperationHooks {
  /**
   * Called once `state` is durable, and with an `itemId` when that item's
   * change is on disk but not yet journaled. Throwing simulates a crash at that
   * point: nothing else is changed or recorded, and the error is rethrown.
   */
  afterState?: (state: OperationState, itemId?: string) => Promise<void> | void;
}

/** What this machine permits right now. */
export interface LiveAuthority {
  policy: PermissionPolicy;
  projectPaths: readonly string[];
  approvedRootPaths: readonly string[];
  projects?: readonly { id: string; path: string }[];
  approvedRoots?: readonly { path: string; realPath: string }[];
}

export interface OperationEnvironment {
  journal: OperationJournal;
  homeDir: string;
  archiveDir: string;
  os: SupportedOs;
  /** Called under the operation lock, so waiting for it cannot make this stale. */
  loadAuthority: () => Promise<LiveAuthority>;
  fs?: OperationFs;
  hooks?: OperationHooks;
  lock?: FileLockOptions;
}

export interface ExecutePlanInput extends OperationEnvironment {
  plan: OperationPlan;
  /** The digest the user saw when confirming. */
  expectedPlanDigest: string;
  confirm: boolean;
  now?: Date;
}

export interface RollbackInput extends OperationEnvironment {
  operationId: string;
}

export type RecoverInput = OperationEnvironment;

export interface RecoveryAction {
  operationId: string;
  fromState: OperationState;
  /** Equal to `fromState` when the operation still needs a manual decision. */
  toState: OperationState;
  note: string;
}

export type RecoveryResult = RecoveryReport & { actions: RecoveryAction[] };

/** An expected reason for a filesystem step not to go ahead or not to count. */
class StepError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StepError";
  }
}

/** One run under the operation lock. */
interface Run {
  journal: OperationJournal;
  os: SupportedOs;
  fs: OperationFs;
  hooks: OperationHooks;
  archiveDir: string;
  authority: LiveAuthority;
  boundaries: BoundarySet;
  /** Null when home cannot be resolved; see `hasPermission`. */
  homeRealPath: string | null;
  /** The directories this run itself put back, by their place. */
  putBackHere: Map<string, EntryIdentity>;
}

type EntryIdentity = Pick<Stats, "dev" | "ino">;

/** Holds the operation lock around `fn` and refuses to start on a damaged journal. */
function withRun<T>(env: OperationEnvironment, fn: (run: Run) => Promise<T>): Promise<T> {
  return env.journal.withOperationLock(async () => {
    const { suspended, corruptedFiles } = await env.journal.inspectHealth();
    if (suspended) {
      throw new JournalSuspendedError(corruptedFiles);
    }
    const authority = await env.loadAuthority();
    const fs = env.fs ?? nodeOperationFs;
    return fn({
      journal: env.journal,
      os: env.os,
      fs,
      hooks: env.hooks ?? {},
      archiveDir: env.archiveDir,
      authority,
      boundaries: await resolveLiveBoundaries({ homeDir: env.homeDir, os: env.os, ...authority }),
      homeRealPath: await fs.realpath(env.homeDir).catch(() => null),
      putBackHere: new Map(),
    });
  }, env.lock);
}

/**
 * Applies a confirmed plan (Astra §4.2). The full intent, including where every
 * entry goes, is journaled before the first change, so an interrupted run can
 * always be resolved from the journal and the disk.
 *
 * A refused plan resolves to `FAILED` with a record that was never written:
 * nothing happened, so there is nothing to recover. Once journaled, the result
 * is `COMMITTED`, `ROLLED_BACK`, or `RECOVERY_REQUIRED` when undoing failed too.
 *
 * Rejects when the journal is suspended or cannot be written. In the latter
 * case it stops at once rather than change files it can no longer account for.
 */
export async function executePlan(input: ExecutePlanInput): Promise<OperationExecutionResult> {
  const { plan } = input;
  return withRun(input, async (run) => {
    const refusals = await refusePlan(input, run);
    if (refusals.length > 0) {
      const record = newRecord(plan, ["PLANNED", "FAILED"], refusals[0]);
      return resultOf(record, { errors: refusals });
    }

    let record = await run.journal.create(newRecord(plan, ["PLANNED", "PREFLIGHTED", "CONFIRMED"]));
    await run.hooks.afterState?.("CONFIRMED");
    record = await advance(run, record, "JOURNAL_PREPARED");

    for (const item of plan.items) {
      const prepared = await attempt(() => prepareItem(item, run));
      if ("failure" in prepared) {
        return unwind(run, record, prepared.failure);
      }
      await run.hooks.afterState?.("JOURNAL_PREPARED", item.itemId);
    }
    record = await advance(run, record, "BACKUP_READY");
    record = await advance(run, record, "APPLYING");

    for (const item of plan.items) {
      const applied = await attempt(() => applyItem(item, run));
      if ("failure" in applied) {
        return unwind(run, record, applied.failure);
      }
      await run.hooks.afterState?.("APPLYING", item.itemId);
      record = await run.journal.recordCompletedStep(record.operationId, appliedStep(item));
    }
    // Every item was checked against the disk right after its own change.
    record = await advance(run, record, "VERIFIED");
    await markOriginsRestored(run, record);
    record = await advance(run, record, "COMMITTED");

    await tidyArchive(run, record);
    const places = plan.items.map(placeOf);
    return resultOf(record, {
      changedPaths: places,
      restoredPaths: record.kind === "restore" ? places : [],
    });
  });
}

/**
 * Undoes one journaled operation, whether it was committed or interrupted.
 * Nothing is ever overwritten: an item whose place is taken, or whose backup no
 * longer is what was put there, stays as it is and blocks the rollback, while
 * the remaining items are still brought back. Once the obstacle is gone, a
 * blocked rollback can be requested again and continues with what is left.
 *
 * A rollback changes live locations like any other operation, so it needs the
 * grants that are in force now, not those from when the operation was applied:
 *
 * - Putting an archived or unlinked entry back needs `restore-owned`.
 * - Undoing a restore takes a live entry away again, so it needs what the
 *   original operation needed: `archive-owned` or `unlink-owned`.
 *
 * Without them nothing happens at all: the result carries `permission-denied`
 * and the unchanged record, so the rollback works once the grant exists. The
 * automatic undo of a failed apply is exempt (see `unwind`).
 *
 * Rejects when the journal is suspended, the operation is unknown, or it is in
 * a state that cannot be rolled back.
 */
export async function rollbackOperation(input: RollbackInput): Promise<OperationExecutionResult> {
  const { operationId } = input;
  return withRun(input, async (run) => {
    const record = await run.journal.load(operationId);
    if (record === null) {
      throw new JournalError("operation-not-found", `operation ${operationId} is not journaled`);
    }
    if (!ALLOWED_TRANSITIONS[record.state].includes("ROLLED_BACK")) {
      throw new JournalTransitionError(operationId, record.state, "ROLLED_BACK");
    }
    const refusals = await refuseRollback(record, run);
    if (refusals.length > 0) {
      return resultOf(record, { errors: refusals });
    }
    const { restoredPaths, errors } = await undoItems(run, record);
    const finished = await (errors[0] === undefined
      ? advance(run, record, "ROLLED_BACK", {
          note: "rolled back on request",
          // What blocked an earlier attempt is resolved now.
          ...(record.state === "ROLLBACK_BLOCKED" ? { error: null } : {}),
        })
      : advance(run, record, "ROLLBACK_BLOCKED", {
          note: joinMessages(errors),
          error: errors[0],
        }));
    await tidyArchive(run, finished);
    return resultOf(finished, { changedPaths: restoredPaths, restoredPaths, errors });
  });
}

/** One refusal for every item whose rollback no current grant allows. */
async function refuseRollback(record: JournalRecord, run: Run): Promise<JournalErrorInfo[]> {
  const refusals: JournalErrorInfo[] = [];
  for (const item of record.items) {
    const kind = await undoingAmountsTo(item, record, run);
    if (kind === null) {
      continue;
    }
    const place = placeOf(item);
    const isGranted = hasPermission(
      run.authority.policy,
      await realPlaceOf(place, run),
      permissionForOperation(kind),
      run.os,
      { homeRealPath: run.homeRealPath },
    );
    if (!isGranted) {
      refusals.push({
        code: "permission-denied",
        message: `${place}: ${describeOperationBlocker("permission-not-granted", kind)}`,
      });
    }
  }
  return refusals;
}

/** The operation that undoing an item is equal to; null when it changes no live entry. */
async function undoingAmountsTo(
  item: OperationItemPlan,
  record: JournalRecord,
  run: Run,
): Promise<OperationKind | null> {
  if (item.kind !== "restore") {
    return mappingOf(record, item)?.restoredAt == null ? "restore" : null;
  }
  // Without its original operation `undoRestore` never takes an entry away.
  return (await run.journal.findBackupOrigin(item.itemId, backupPathOf(item)))?.kind ?? null;
}

/**
 * Where a place really is, which is what grants cover. The entry itself is not
 * followed, and directories that are gone by now are taken as written.
 */
async function realPlaceOf(place: string, run: Run): Promise<string> {
  const p = pathModuleFor(run.os);
  const parentPath = p.dirname(place);
  if (parentPath === place) {
    return place;
  }
  const realParent = await run.fs.realpath(parentPath).catch(() => realPlaceOf(parentPath, run));
  return p.join(realParent, p.basename(place));
}

/**
 * Resolves operations an earlier process left unfinished. It only reads the
 * disk and updates the journal: an operation is closed when every item provably
 * is either fully applied or still in its original place, and anything else is
 * left for the user as `RECOVERY_REQUIRED`.
 *
 * On a damaged journal it reports the damage and does nothing.
 */
export async function recoverPendingOperations(input: RecoverInput): Promise<RecoveryResult> {
  const actions: RecoveryAction[] = [];
  try {
    return await withRun(input, async (run) => {
      const oldestFirst = (await run.journal.list()).reverse();
      for (const record of oldestFirst) {
        const { operationId, state } = record;
        if (NEVER_STARTED.has(state)) {
          const note = NOTHING_CHANGED;
          await advance(run, record, "FAILED", { note });
          await advance(run, record, "ROLLED_BACK", { note });
          actions.push({ operationId, fromState: state, toState: "ROLLED_BACK", note });
        } else if (PATH_TO_COMMITTED[state] !== undefined) {
          actions.push(await recoverOperation(run, record, PATH_TO_COMMITTED[state]));
        }
      }
      return { ...(await run.journal.inspectHealth()), actions };
    });
  } catch (error) {
    if (error instanceof JournalSuspendedError) {
      return { ...(await input.journal.inspectHealth()), actions };
    }
    throw error;
  }
}

/** A crash between confirmation and the intent record; no change can follow it. */
const NEVER_STARTED: ReadonlySet<OperationState> = new Set<OperationState>([
  "PLANNED",
  "PREFLIGHTED",
  "CONFIRMED",
]);

/** The unfinished states, with the legal way to close each as committed. */
const PATH_TO_COMMITTED: Partial<Record<OperationState, readonly OperationState[]>> = {
  JOURNAL_PREPARED: ["APPLYING", "VERIFIED", "COMMITTED"],
  BACKUP_READY: ["APPLYING", "VERIFIED", "COMMITTED"],
  APPLYING: ["VERIFIED", "COMMITTED"],
  VERIFIED: ["COMMITTED"],
  FAILED: ["RECOVERY_REQUIRED", "COMMITTED"],
  RECOVERY_REQUIRED: ["COMMITTED"],
};

const NOTHING_CHANGED = "no filesystem mutation had occurred";

async function recoverOperation(
  run: Run,
  record: JournalRecord,
  pathToCommitted: readonly OperationState[],
): Promise<RecoveryAction> {
  const { operationId, state: fromState } = record;
  const outcomes: ItemOutcome[] = [];
  for (const item of record.items) {
    const judged = await attempt(() => classifyItem(item, record, run));
    const outcome: ItemOutcome =
      "failure" in judged
        ? { status: "unclear", detail: `${placeOf(item)}: ${judged.failure.message}` }
        : judged.value;
    outcomes.push(outcome);
    if (outcome.status === "applied") {
      // A later rollback relies on this to tell a moved entry from an untouched one.
      await run.journal.recordCompletedStep(operationId, appliedStep(item));
    }
  }

  if (outcomes.every(({ status }) => status === "applied")) {
    const note = "every change was found completed and verified on disk";
    await markOriginsRestored(run, record);
    for (const state of pathToCommitted) {
      await advance(run, record, state, { note, error: null });
    }
    return { operationId, fromState, toState: "COMMITTED", note };
  }
  if (outcomes.every(({ status }) => status === "untouched")) {
    const note =
      record.completedSteps.length === 0
        ? NOTHING_CHANGED
        : "every target was found back in its original place";
    await advance(run, record, "ROLLED_BACK", { note });
    return { operationId, fromState, toState: "ROLLED_BACK", note };
  }

  const note = outcomes
    .map((outcome, index) => {
      const item = record.items[index];
      return outcome.status === "unclear" || item === undefined
        ? outcome.detail
        : `${placeOf(item)}: ${outcome.status}`;
    })
    .join("; ");
  if (fromState !== "RECOVERY_REQUIRED") {
    await advance(run, record, "RECOVERY_REQUIRED", {
      note,
      ...(record.error === null ? { error: { code: "recovery-required", message: note } } : {}),
    });
  }
  return { operationId, fromState, toState: "RECOVERY_REQUIRED", note };
}

type ItemOutcome =
  { status: "applied" | "untouched"; detail?: undefined } | { status: "unclear"; detail: string };

/** Judges one item of an interrupted operation by what is on disk now. */
async function classifyItem(
  item: OperationItemPlan,
  record: JournalRecord,
  run: Run,
): Promise<ItemOutcome> {
  const [place, backupPath] = [placeOf(item), backupPathOf(item)];
  const here = await inspectPlace(place, item, run);
  const backup = await inspectEntry(backupPath, item, run);

  if (item.kind === "restore") {
    // The backup of a link stays in the archive, that of a directory moves out.
    const movesBackup = !isLinkType(item.target.linkType);
    if (here.status === "original" && (!movesBackup || backup.status === "absent")) {
      return { status: "applied" };
    }
    if (here.status === "absent" && backup.status === "original") {
      return { status: "untouched" };
    }
  } else {
    if (here.status === "absent" && backup.status === "original") {
      return { status: "applied" };
    }
    if (
      here.status === "original" &&
      (backup.status === "absent" || mappingOf(record, item)?.restoredAt != null)
    ) {
      return { status: "untouched" };
    }
  }
  return {
    status: "unclear",
    detail: `${place} ${describeEntry(here)}, while its backup ${backupPath} ${describeEntry(backup)}`,
  };
}

/** Everything that must hold before the first journal write; empty when it does. */
async function refusePlan(input: ExecutePlanInput, run: Run): Promise<JournalErrorInfo[]> {
  const { plan, confirm } = input;
  if (confirm !== true) {
    return [{ code: "confirmation-required", message: "the plan was not explicitly confirmed" }];
  }
  if (!verifyPlanIntegrity(plan)) {
    return [{ code: "plan-tampered", message: "the plan does not match its own digest" }];
  }
  const inconsistent = inconsistencies(plan, run.os);
  if (inconsistent.length > 0) {
    return inconsistent;
  }
  const { failures } = await preflightPlan({
    plan,
    // Preflight skips the comparison when the digest is undefined.
    expectedPlanDigest: input.expectedPlanDigest ?? "",
    policy: run.authority.policy,
    homeDir: input.homeDir,
    projectPaths: run.authority.projectPaths,
    approvedRootPaths: run.authority.approvedRootPaths,
    ...(run.authority.projects === undefined ? {} : { projects: run.authority.projects }),
    ...(run.authority.approvedRoots === undefined
      ? {}
      : { approvedRoots: run.authority.approvedRoots }),
    archiveDir: run.archiveDir,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  if (failures.length > 0) {
    return failures.map(({ code, message, path }) => ({
      code,
      message: path === null ? message : `${path}: ${message}`,
    }));
  }
  return refuseUnknownBackups(plan, run);
}

/** The planner never produces these, but a plan can also come from a file. */
function inconsistencies(plan: OperationPlan, os: SupportedOs): JournalErrorInfo[] {
  const problems = [
    ...(plan.os === os ? [] : [`the plan was made for ${plan.os}, not ${os}`]),
    ...(plan.items.every((item) => item.kind === plan.kind)
      ? []
      : ["the plan mixes several kinds of operation"]),
    ...(new Set(plan.items.map((item) => item.itemId)).size === plan.items.length
      ? []
      : ["the plan uses an item id twice"]),
  ];
  return problems.map((message) => ({ code: "invalid-plan", message }));
}

/**
 * A plan digest is no signature, so a restore must also agree with the journal:
 * only what the Hub archived itself goes back, and only to where it came from.
 */
async function refuseUnknownBackups(plan: OperationPlan, run: Run): Promise<JournalErrorInfo[]> {
  const refusals: JournalErrorInfo[] = [];
  for (const item of plan.items.filter(({ kind }) => kind === "restore")) {
    const backupPath = backupPathOf(item);
    const origin = await run.journal.findBackupOrigin(item.itemId, backupPath);
    const mapping = origin === null ? undefined : mappingOf(origin, item);
    if (
      origin?.state !== "COMMITTED" ||
      mapping === undefined ||
      mapping.restoredAt !== null ||
      mapping.sourcePath !== item.destinationPath ||
      mapping.linkType !== item.target.linkType ||
      mapping.symlinkTarget !== item.target.symlinkTarget ||
      mapping.treeDigest !== item.target.treeDigest
    ) {
      refusals.push({
        code: "backup-not-journaled",
        message: `${backupPath}: no committed operation still lists this as the backup of ${placeOf(item)}`,
      });
    }
  }
  return refusals;
}

function newRecord(
  plan: OperationPlan,
  states: [OperationState, ...OperationState[]],
  error: JournalErrorInfo | null = null,
): JournalRecord {
  const at = new Date().toISOString();
  return {
    schemaVersion: 1,
    operationId: `op-${randomUUID()}`,
    planId: plan.planId,
    planDigest: plan.planDigest,
    kind: plan.kind,
    state: states.at(-1) ?? states[0],
    createdAt: at,
    updatedAt: at,
    items: plan.items,
    completedSteps: [],
    // Written ahead of the backups themselves. A restore makes none.
    backupMappings:
      plan.kind === "restore" || error !== null
        ? []
        : plan.items.map((item) => ({
            itemId: item.itemId,
            sourcePath: item.target.lexicalPath,
            backupPath: backupPathOf(item),
            restoredAt: null,
            linkType: item.target.linkType,
            symlinkTarget: item.target.symlinkTarget,
            treeDigest: item.target.treeDigest,
          })),
    error,
    history: states.map((state) => ({ state, at })),
  };
}

function resultOf(
  journal: JournalRecord,
  outcome: Partial<Pick<OperationExecutionResult, "changedPaths" | "restoredPaths" | "errors">>,
): OperationExecutionResult {
  return {
    operationId: journal.operationId,
    state: journal.state,
    journal,
    changedPaths: [],
    restoredPaths: [],
    errors: [],
    ...outcome,
  };
}

async function advance(
  run: Run,
  record: JournalRecord,
  state: OperationState,
  opts: TransitionOptions = {},
): Promise<JournalRecord> {
  const next = await run.journal.transition(record.operationId, state, opts);
  await run.hooks.afterState?.(state);
  return next;
}

/**
 * Runs filesystem work only. Journal writes and hooks stay outside, because a
 * failure there must stop the run instead of triggering more changes.
 */
async function attempt<T>(
  step: () => Promise<T>,
): Promise<{ value: T } | { failure: JournalErrorInfo }> {
  try {
    return { value: await step() };
  } catch (error) {
    const { code, message }: NodeJS.ErrnoException =
      error instanceof Error ? error : new Error(String(error));
    return { failure: { code: code ?? "unexpected-error", message } };
  }
}

function joinMessages(errors: readonly JournalErrorInfo[]): string {
  return errors.map(({ message }) => message).join("; ");
}

/**
 * Puts back what this run already changed, the failed item included. Needs no
 * grant of its own: it only reverts, under the same lock, what the user has just
 * confirmed, and refusing would leave the operation half done.
 */
async function unwind(
  run: Run,
  record: JournalRecord,
  failure: JournalErrorInfo,
): Promise<OperationExecutionResult> {
  const failed = await advance(run, record, "FAILED", { error: failure, note: failure.message });
  const { restoredPaths, errors } = await undoItems(run, failed);
  const finished = await (errors.length === 0
    ? advance(run, failed, "ROLLED_BACK", { note: "undone automatically after the failure" })
    : advance(run, failed, "RECOVERY_REQUIRED", { note: joinMessages(errors) }));
  await tidyArchive(run, finished);
  return resultOf(finished, { restoredPaths, errors: [failure, ...errors] });
}

/** Undoes items last to first and keeps going past one that cannot be undone. */
async function undoItems(
  run: Run,
  record: JournalRecord,
): Promise<{ restoredPaths: string[]; errors: JournalErrorInfo[] }> {
  const { journal } = run;
  const restoredPaths: string[] = [];
  const errors: JournalErrorInfo[] = [];
  for (const item of [...record.items].reverse()) {
    const wasApplied = record.completedSteps.includes(appliedStep(item));
    if (item.kind === "restore") {
      const origin = await journal.findBackupOrigin(item.itemId, backupPathOf(item));
      const undone = await attempt(() => undoRestore(item, wasApplied, origin, run));
      if ("failure" in undone) {
        errors.push(undone.failure);
      } else {
        // `untouched` after it was applied: an earlier undo moved the entry back
        // into the archive but was interrupted before this was recorded. Left as
        // restored, nothing could ever bring the entry out of the archive again.
        const isArchivedAgain = undone.value === "reverted" || wasApplied;
        if (isArchivedAgain && origin !== null && mappingOf(origin, item)?.restoredAt != null) {
          await journal.updateBackupMapping(origin.operationId, item.itemId, { restoredAt: null });
        }
        if (undone.value === "reverted") {
          restoredPaths.push(placeOf(item));
        }
      }
    } else if (mappingOf(record, item)?.restoredAt == null) {
      const undone = await attempt(() => undoRemoval(item, wasApplied, run));
      if ("failure" in undone) {
        errors.push(undone.failure);
      } else if (undone.value === "reverted") {
        const restoredAt = new Date().toISOString();
        await journal.updateBackupMapping(record.operationId, item.itemId, { restoredAt });
        restoredPaths.push(placeOf(item));
      }
    }
  }
  return { restoredPaths, errors };
}

/** Closes the original operations' mappings; safe to repeat after a crash. */
async function markOriginsRestored(run: Run, record: JournalRecord): Promise<void> {
  if (record.kind !== "restore") {
    return;
  }
  const restoredAt = new Date().toISOString();
  for (const item of record.items) {
    // Null only when the original record was quarantined in the meantime.
    const origin = await run.journal.findBackupOrigin(item.itemId, backupPathOf(item));
    if (origin !== null && mappingOf(origin, item)?.restoredAt === null) {
      await run.journal.updateBackupMapping(origin.operationId, item.itemId, { restoredAt });
    }
  }
}

/** Makes the way back exist before anything is taken away. */
async function prepareItem(item: OperationItemPlan, run: Run): Promise<void> {
  if (item.kind === "restore") {
    return;
  }
  const backupPath = backupPathOf(item);
  await ensureArchiveParent(backupPath, run);
  await expectVacant(backupPath, run);
  if (item.kind !== "archive") {
    await createLink(item, backupPath, run);
    await expectBackup(item, run);
  }
}

/** Applies one item and verifies the result on disk. */
async function applyItem(item: OperationItemPlan, run: Run): Promise<void> {
  if (item.kind === "restore") {
    await putBack(item, run);
    return;
  }
  const { lexicalPath } = item.target;
  if (item.kind === "archive") {
    // Preflight has looked already, but earlier items took time since.
    await expectUnchanged(item, run);
    await moveEntry(lexicalPath, backupPathOf(item), run);
  } else {
    await expectBackup(item, run);
    await expectUnchanged(item, run);
    // Fails on a directory, so a target can never be deleted through its link.
    await run.fs.unlink(lexicalPath);
    await expectVacant(lexicalPath, run);
  }
  await expectBackup(item, run);
}

/** `untouched` means there was nothing to undo. */
type UndoOutcome = "reverted" | "untouched";

/** Undoes an archive or unlink. Throws when that could lose or overwrite anything. */
async function undoRemoval(
  item: OperationItemPlan,
  wasApplied: boolean,
  run: Run,
): Promise<UndoOutcome> {
  const place = placeOf(item);
  const here = await inspectPlace(place, item, run);
  const backup = await inspectEntry(backupPathOf(item), item, run);
  if (here.status !== "absent") {
    // Never taken away in the first place, or put back by an interrupted undo.
    const neverMoved = backup.status === "absent" && !wasApplied;
    const alreadyBack =
      here.status === "original" &&
      (isLinkType(item.target.linkType) ||
        (here.verified && (backup.status === "absent" || !wasApplied)));
    if (neverMoved || alreadyBack) {
      return wasApplied ? "reverted" : "untouched";
    }
    throw new StepError(
      "source-occupied",
      `${place}: something exists here now and was left alone; ` +
        `the backup ${backupPathOf(item)} ${describeEntry(backup)}`,
    );
  }
  await putBack(item, run);
  return "reverted";
}

/** Undoes a restore. Throws when that could lose or overwrite anything. */
async function undoRestore(
  item: OperationItemPlan,
  wasApplied: boolean,
  origin: JournalRecord | null,
  run: Run,
): Promise<UndoOutcome> {
  const [place, backupPath] = [placeOf(item), backupPathOf(item)];
  const isLink = isLinkType(item.target.linkType);
  const here = await inspectPlace(place, item, run);
  const backup = await inspectEntry(backupPath, item, run);
  const nothingRestored = isLink
    ? here.status === "absent" || (here.status === "changed" && !wasApplied)
    : backup.status === "original";
  if (nothingRestored) {
    return "untouched";
  }
  if (origin?.state !== "COMMITTED") {
    // Without that record nothing could bring the entry back out of the archive.
    throw new StepError(
      "backup-not-journaled",
      `${place}: the operation that archived this entry can no longer take it back`,
    );
  }
  if (here.status !== "original") {
    throw new StepError("target-changed", `${place}: the restored entry ${describeEntry(here)}`);
  }
  if (!here.verified && !(await isPutBackHere(place, run))) {
    // Without a digest any directory looks like the restored one.
    throw new StepError(
      "target-unverified",
      `${place}: no digest was recorded, so this may be another directory than the restored one; ` +
        "it was left alone and can be archived with a new plan instead",
    );
  }
  await expectWritableParent(place, run);
  if (isLink) {
    await expectBackup(item, run);
    await run.fs.unlink(place);
    await expectVacant(place, run);
  } else {
    await ensureArchiveParent(backupPath, run);
    await moveEntry(place, backupPath, run);
  }
  await expectBackup(item, run);
  return "reverted";
}

/** Returns a backup to its original place, which must be free. */
async function putBack(item: OperationItemPlan, run: Run): Promise<void> {
  const [place, backupPath] = [placeOf(item), backupPathOf(item)];
  await expectWritableParent(place, run);
  await expectInsideArchive(backupPath, run);
  await expectBackup(item, run);
  await expectVacant(place, run);
  if (isLinkType(item.target.linkType)) {
    // Recreated, not moved: this fails if the place was taken in the meantime,
    // works across volumes, and keeps the backup whatever happens next.
    await createLink(item, place, run);
  } else {
    // Moving keeps the identity, by which an automatic undo knows it again.
    const { dev, ino } = await run.fs.lstat(backupPath);
    await moveEntry(backupPath, place, run);
    run.putBackHere.set(place, { dev, ino });
  }
  await expectUnchanged(item, run);
}

/** Whether the entry is the very directory this run moved there. */
async function isPutBackHere(place: string, run: Run): Promise<boolean> {
  const moved = run.putBackHere.get(place);
  const here = moved === undefined ? null : await lstatOrNull(place, run);
  return here !== null && here.dev === moved?.dev && here.ino === moved.ino;
}

/**
 * Moves an entry within one volume. `rename` replaces an empty directory, or
 * anything when a link is moved, hence the check right before it. There is no
 * portable way to close the remaining gap; a directory with content is safe.
 */
async function moveEntry(from: string, to: string, run: Run): Promise<void> {
  await expectVacant(to, run);
  try {
    await run.fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EXDEV") {
      throw new StepError(
        "cross-volume-unsupported",
        `${from}: moving to another volume (${to}) is not supported`,
      );
    }
    throw error;
  }
  await expectVacant(from, run);
}

async function createLink(item: OperationItemPlan, linkPath: string, run: Run): Promise<void> {
  const { symlinkTarget, linkType } = item.target;
  if (symlinkTarget === null) {
    throw new StepError("invalid-plan", `${linkPath}: the link target was not recorded`);
  }
  await run.fs.symlink(symlinkTarget, linkPath, linkType === "junction" ? "junction" : "dir");
}

type EntryState =
  | { status: "absent" }
  /** `verified` is false when no digest was recorded and only the type could be compared. */
  | { status: "original"; verified: boolean }
  | { status: "changed"; detail: string };

function describeEntry(state: EntryState): string {
  switch (state.status) {
    case "absent":
      return "is missing";
    case "original":
      return "is present and unchanged";
    case "changed":
      return `is not what was recorded (${state.detail})`;
  }
}

/** Compares an entry with what the plan recorded. Throws when it cannot be read. */
async function inspectEntry(
  entryPath: string,
  item: OperationItemPlan,
  run: Run,
): Promise<EntryState> {
  const { linkType, symlinkTarget, treeDigest } = item.target;
  const stats = await lstatOrNull(entryPath, run);
  if (stats === null) {
    return { status: "absent" };
  }
  if (isLinkType(linkType)) {
    if (!stats.isSymbolicLink()) {
      return { status: "changed", detail: "it is not a link" };
    }
    const text = await run.fs.readlink(entryPath);
    return text === symlinkTarget
      ? { status: "original", verified: true }
      : { status: "changed", detail: `it points to ${text} instead of ${symlinkTarget}` };
  }
  if (!stats.isDirectory()) {
    return { status: "changed", detail: "it is not a directory" };
  }
  if (treeDigest === null) {
    return { status: "original", verified: false };
  }
  // The archive can lie outside the boundaries if the state directory is a link.
  const realArchive = await run.fs.realpath(run.archiveDir).catch(() => null);
  const live = await computeTreeDigest(entryPath, {
    os: run.os,
    boundaryRealDirs: [...run.boundaries.real, ...(realArchive === null ? [] : [realArchive])],
    excludedDirNames: SCAN_DIGEST_EXCLUDED_DIR_NAMES,
    excludedFileNames: SCAN_DIGEST_EXCLUDED_FILE_NAMES,
  });
  if (!live.complete) {
    return {
      status: "changed",
      detail: `its content cannot be verified: ${live.incompleteReasons.join(", ")}`,
    };
  }
  return live.digest === treeDigest
    ? { status: "original", verified: true }
    : { status: "changed", detail: "its content differs" };
}

/** Like `inspectEntry`, for a place outside the archive; it must still be approved. */
async function inspectPlace(place: string, item: OperationItemPlan, run: Run): Promise<EntryState> {
  const parent = await verifyParent(place, run);
  if (!parent.allowed) {
    // An unreadable parent is reported as not found too, which proves nothing.
    if (parent.reason === "not-found" && (await lstatOrNull(place, run)) === null) {
      return { status: "absent" };
    }
    throw new StepError("outside-boundary", `${place}: not inside an approved boundary any more`);
  }
  return inspectEntry(place, item, run);
}

async function expectUnchanged(item: OperationItemPlan, run: Run): Promise<void> {
  const place = placeOf(item);
  const state = await inspectEntry(place, item, run);
  if (state.status !== "original") {
    throw new StepError("target-changed", `${place}: the entry ${describeEntry(state)}`);
  }
}

async function expectBackup(item: OperationItemPlan, run: Run): Promise<void> {
  const backupPath = backupPathOf(item);
  const state = await inspectEntry(backupPath, item, run);
  if (state.status !== "original") {
    throw new StepError(
      state.status === "absent" ? "backup-missing" : "backup-changed",
      `${backupPath}: the backup ${describeEntry(state)}`,
    );
  }
}

async function expectVacant(entryPath: string, run: Run): Promise<void> {
  if ((await lstatOrNull(entryPath, run)) !== null) {
    throw new StepError("destination-exists", `${entryPath}: something exists at this path`);
  }
}

/** Null only when the entry verifiably does not exist. */
async function lstatOrNull(entryPath: string, run: Run): Promise<Stats | null> {
  try {
    return await run.fs.lstat(entryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

function verifyParent(entryPath: string, run: Run) {
  const parentPath = pathModuleFor(run.os).dirname(entryPath);
  return verifyPathWithinBoundaries(parentPath, run.boundaries, run.os);
}

async function expectWritableParent(entryPath: string, run: Run): Promise<void> {
  const parent = await verifyParent(entryPath, run);
  if (!parent.allowed) {
    throw parent.reason === "not-found"
      ? new StepError("parent-missing", `${entryPath}: the containing directory is gone`)
      : new StepError("outside-boundary", `${entryPath}: not inside an approved boundary any more`);
  }
  try {
    await run.fs.access(parent.realPath, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new StepError(
      "parent-not-writable",
      `${entryPath}: the containing directory is not writable`,
    );
  }
}

/** Requires an existing parent that lies in the archive as written and in reality. */
async function expectInsideArchive(entryPath: string, run: Run): Promise<void> {
  const parentPath = pathModuleFor(run.os).dirname(entryPath);
  if (isWrittenInsideArchive(entryPath, run)) {
    const [realArchive, realParent] = await Promise.all([
      run.fs.realpath(run.archiveDir),
      run.fs.realpath(parentPath),
    ]).catch(() => [null, null]);
    if (realArchive === null || realParent === null) {
      throw new StepError("backup-missing", `${entryPath}: the backup is missing`);
    }
    if (isPathInside(realArchive, realParent, run.os)) {
      return;
    }
  }
  throw new StepError("outside-archive", `${entryPath}: not inside the archive directory`);
}

async function ensureArchiveParent(entryPath: string, run: Run): Promise<void> {
  if (isWrittenInsideArchive(entryPath, run)) {
    // Private, since an archived skill may come from a private directory.
    const parentPath = pathModuleFor(run.os).dirname(entryPath);
    await run.fs.mkdir(parentPath, { recursive: true, mode: 0o700 });
  }
  await expectInsideArchive(entryPath, run);
}

function isWrittenInsideArchive(entryPath: string, run: Run): boolean {
  const p = pathModuleFor(run.os);
  return (
    p.isAbsolute(entryPath) &&
    p.normalize(entryPath) === entryPath &&
    isPathInside(run.archiveDir, p.dirname(entryPath), run.os)
  );
}

/**
 * Removes archive directories left empty by the operation. Best effort, and
 * `rmdir` refuses anything that still has content.
 */
async function tidyArchive(run: Run, record: JournalRecord): Promise<void> {
  const p = pathModuleFor(run.os);
  for (const item of record.items) {
    let dirPath = p.dirname(backupPathOf(item));
    while (dirPath !== run.archiveDir && isPathInside(run.archiveDir, dirPath, run.os)) {
      try {
        await run.fs.rmdir(dirPath);
      } catch {
        break;
      }
      dirPath = p.dirname(dirPath);
    }
  }
}

/** Where the user keeps the entry, as opposed to its place in the archive. */
function placeOf(item: OperationItemPlan): string {
  return item.kind === "restore" && item.destinationPath !== null
    ? item.destinationPath
    : item.target.lexicalPath;
}

function backupPathOf(item: OperationItemPlan): string {
  const backupPath = item.kind === "archive" ? item.destinationPath : item.backupPath;
  if (backupPath === null) {
    throw new StepError("invalid-plan", `${item.target.lexicalPath}: no archive path was planned`);
  }
  return backupPath;
}

function mappingOf(record: JournalRecord, item: OperationItemPlan) {
  return record.backupMappings.find((mapping) => mapping.itemId === item.itemId);
}

function appliedStep(item: OperationItemPlan): string {
  return `applied:${item.itemId}`;
}
