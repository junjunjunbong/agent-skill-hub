import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import nodeFs from "node:fs/promises";
import type { ManagedInstallationDto } from "../../shared/contracts/catalog.js";
import type {
  JournalErrorInfo,
  JournalRecord,
  OperationCatalogRef,
  OperationExecutionResult,
  OperationItemPlan,
  OperationKind,
  OperationPlan,
  OperationState,
  RecoveryReport,
} from "../../shared/contracts/operations.js";
import type { TreeDigestResult } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { writeHubManagedMarker } from "../catalog/marker.js";
import type { CatalogService } from "../catalog/service.js";
import type { CatalogStore } from "../catalog/store.js";
import { computeTreeDigest, SCAN_DIGEST_EXCLUSIONS } from "../identity/tree-digest.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import { hasPermission, type PermissionPolicy } from "../policy/permissions.js";
import { syncDirectory, type FileLockOptions } from "../storage/atomic.js";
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
  isManagedOperation,
  permissionForOperation,
  verifyPlanIntegrity,
  type CatalogReader,
  type InstallationLookup,
} from "./planner.js";
import {
  preflightPlan,
  STAGING_PREFIX,
  verifyManagedCopy,
  type ExpectedRevision,
} from "./preflight.js";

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
  /** Only ever used on a staging directory that this module made. */
  removeTree(dirPath: string): Promise<void>;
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
  removeTree: (dirPath) => nodeFs.rm(dirPath, { recursive: true }),
};

export interface OperationHooks {
  /**
   * Called once `state` is durable, and with an `itemId` when that item's
   * change is on disk, or for `VERIFIED` in the catalog, but not yet journaled.
   * Throwing simulates a crash at that point: nothing else is changed or
   * recorded, and the error is rethrown.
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

/** `CatalogService` satisfies it. */
export type OperationCatalog = CatalogReader & Pick<CatalogService, "withLockedCatalog">;

export interface OperationEnvironment {
  journal: OperationJournal;
  homeDir: string;
  archiveDir: string;
  /** The Hub's own state, where nothing may be installed; `archiveDir` by default. */
  stateDir?: string;
  /**
   * Needed for the managed kinds. LOCK ORDER: its `catalog.lock` is only ever
   * taken inside the operation lock, never the other way round.
   */
  catalog?: OperationCatalog;
  /** Settles ownership in preflight for every kind; see `PreflightInput`. */
  lookupInstallationByRealPath?: InstallationLookup;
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
  catalog: OperationCatalog | null;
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
      catalog: env.catalog ?? null,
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
 *
 * The managed kinds stage their copy beside the target before anything is
 * changed, and enter the installation into the catalog as the last step before
 * `COMMITTED`. If the catalog refuses it, the files are put back as well.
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
      const prepared = await attempt(() => prepareItem(item, record, run));
      if ("failure" in prepared) {
        return unwind(run, record, prepared.failure);
      }
      await run.hooks.afterState?.("JOURNAL_PREPARED", item.itemId);
    }
    record = await advance(run, record, "BACKUP_READY");
    record = await advance(run, record, "APPLYING");

    for (const item of plan.items) {
      const applied = await attempt(() => applyItem(item, record, run));
      if ("failure" in applied) {
        return unwind(run, record, applied.failure);
      }
      await run.hooks.afterState?.("APPLYING", item.itemId);
      record = await run.journal.recordCompletedStep(record.operationId, appliedStep(item));
    }
    // Every item was checked against the disk right after its own change.
    record = await advance(run, record, "VERIFIED");
    await markOriginsRestored(run, record);
    let warnings: string[] = [];
    if (isManagedOperation(record.kind)) {
      record = await run.journal.recordCompletedStep(record.operationId, CATALOG_STEP);
      let catalogOpened = false;
      const installed = await attempt(() =>
        recordInstallations(run, record, () => {
          catalogOpened = true;
        }),
      );
      if ("failure" in installed) {
        // Only this run could have entered anything, so the catalog provably has
        // nothing of the operation unless it was opened to do so.
        return unwind(run, record, installed.failure, { catalogUntouched: !catalogOpened });
      }
      for (const item of plan.items) {
        await run.hooks.afterState?.("VERIFIED", item.itemId);
      }
      warnings = await writeMarkers(record, installed.value);
    }
    record = await advance(
      run,
      record,
      "COMMITTED",
      warnings.length === 0 ? {} : { note: warnings.join("; ") },
    );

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
 * - Undoing a managed operation needs what applying it needed:
 *   `install-managed` or `update-managed`.
 *
 * Undoing a managed operation also takes its record in the catalog back, both
 * or neither. A copy that was edited since is never moved: it blocks.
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
  if (run.catalog === null && record.completedSteps.includes(CATALOG_STEP)) {
    refusals.push({
      code: "catalog-unavailable",
      message: "the operation is recorded in the skill catalog, but no catalog is configured",
    });
  }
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
  if (isManagedOperation(item.kind)) {
    return item.kind;
  }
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
 * Managed operations go one step further, because the catalog has to agree with
 * the disk: an applied one is entered into the catalog, one that was not has its
 * leftover staging directory removed, and an update that was interrupted after
 * moving the old copy away gets it back, provided the grant is still in force.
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
    const judged = await attempt(() =>
      isManagedOperation(item.kind)
        ? classifyManagedItem(item, record, run)
        : classifyItem(item, record, run),
    );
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

  /** What kept a managed operation from being settled although its files are clear. */
  let unsettled: string | null = null;
  if (outcomes.every(({ status }) => status === "applied")) {
    let note = "every change was found completed and verified on disk";
    await markOriginsRestored(run, record);
    if (isManagedOperation(record.kind)) {
      await run.journal.recordCompletedStep(operationId, CATALOG_STEP);
      const installed = await attempt(() => recordInstallations(run, record));
      if ("failure" in installed) {
        unsettled = installed.failure.message;
      } else {
        note = [note, ...(await writeMarkers(record, installed.value))].join("; ");
      }
    }
    if (unsettled === null) {
      for (const state of pathToCommitted) {
        await advance(run, record, state, { note, error: null });
      }
      return { operationId, fromState, toState: "COMMITTED", note };
    }
  } else if (outcomes.every(({ status }) => status === "untouched" || status === "interrupted")) {
    const isInterrupted = outcomes.some(({ status }) => status === "interrupted");
    const note = isInterrupted
      ? "the previous version was put back after an interrupted update"
      : record.completedSteps.length === 0
        ? NOTHING_CHANGED
        : "every target was found back in its original place";
    if (isManagedOperation(record.kind)) {
      let errors = isInterrupted ? await refuseRollback(record, run) : [];
      if (errors.length === 0) {
        ({ errors } = await undoItems(run, record));
      }
      unsettled = errors.length === 0 ? null : joinMessages(errors);
    }
    if (unsettled === null) {
      await advance(run, record, "ROLLED_BACK", { note });
      return { operationId, fromState, toState: "ROLLED_BACK", note };
    }
  }

  const found = outcomes
    .map((outcome, index) => {
      const item = record.items[index];
      return outcome.status === "unclear" || item === undefined
        ? outcome.detail
        : `${placeOf(item)}: ${outcome.status}`;
    })
    .join("; ");
  const note = unsettled === null ? found : `${found}; ${unsettled}`;
  if (fromState !== "RECOVERY_REQUIRED") {
    await advance(run, record, "RECOVERY_REQUIRED", {
      note,
      ...(record.error === null ? { error: { code: "recovery-required", message: note } } : {}),
    });
  }
  return { operationId, fromState, toState: "RECOVERY_REQUIRED", note };
}

type ItemOutcome =
  /** `interrupted`: an update took the old copy away and put nothing in its place. */
  | { status: "applied" | "untouched" | "interrupted"; detail?: undefined }
  | { status: "unclear"; detail: string };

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
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    ...(input.catalog === undefined ? {} : { catalog: input.catalog }),
    ...(input.lookupInstallationByRealPath === undefined
      ? {}
      : { lookupInstallationByRealPath: input.lookupInstallationByRealPath }),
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
    ...unique(plan.items.flatMap(catalogInconsistencies)),
  ];
  return problems.map((message) => ({ code: "invalid-plan", message }));
}

/** Goes into the names of directories, unlike the item id of any other kind. */
const MANAGED_ITEM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

/** A managed item says exactly what it installs over what; no other kind may. */
function catalogInconsistencies(item: OperationItemPlan): string[] {
  const { kind, target, catalogRef: ref } = item;
  if (!isManagedOperation(kind)) {
    return ref === undefined ? [] : [`the plan refers to the catalog, which ${kind} does not use`];
  }
  if (ref === undefined) {
    return [`the plan names no catalog revision, which ${kind} needs`];
  }
  const isUpdate = kind === "update-managed";
  const expectations: [boolean, string][] = [
    [MANAGED_ITEM_ID_PATTERN.test(item.itemId), "the plan uses an item id that is not usable"],
    [
      target.linkType === "directory" && item.destinationPath === target.lexicalPath,
      "the plan installs to another place than its target",
    ],
    [
      isUpdate === (item.backupPath !== null),
      isUpdate ? "the plan names no archive path" : "the plan names a backup of nothing",
    ],
    [
      isUpdate
        ? ref.installationId !== null &&
          ref.previousTreeDigest !== null &&
          ref.previousTreeDigest === target.treeDigest &&
          typeof ref.previousRevisionId === "string"
        : ref.installationId === null &&
          ref.previousTreeDigest === null &&
          (ref.previousRevisionId ?? null) === null,
      isUpdate
        ? "the plan does not say which installation it updates from which revision"
        : "the plan names an installation that cannot exist yet",
    ],
    [!ref.writeMarker || ref.markerNonce !== null, "the plan asks for a marker without a nonce"],
  ];
  return expectations.flatMap(([isMet, message]) => (isMet ? [] : [message]));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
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
      // Its files belong to a catalog record, which only a rollback takes along.
      isManagedOperation(origin.kind) ||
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
    // Written ahead of the backups themselves. A restore makes none, and a new
    // installation replaces nothing.
    backupMappings:
      plan.kind === "restore" || plan.kind === "deploy-managed" || error !== null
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

interface UndoOptions {
  /**
   * The catalog is known to have no trace of the operation although recording it
   * was journaled. The files are then put back without asking the catalog, which
   * may be what failed, for example because another process keeps it locked.
   */
  catalogUntouched?: boolean;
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
  opts: UndoOptions = {},
): Promise<OperationExecutionResult> {
  // Not from VERIFIED, where only the catalog can still refuse.
  const failed = ALLOWED_TRANSITIONS[record.state].includes("FAILED")
    ? await advance(run, record, "FAILED", { error: failure, note: failure.message })
    : record;
  const { restoredPaths, errors } = await undoItems(run, failed, opts);
  const finished = await (errors.length === 0
    ? advance(run, failed, "ROLLED_BACK", {
        note: "undone automatically after the failure",
        error: failure,
      })
    : advance(run, failed, "RECOVERY_REQUIRED", { note: joinMessages(errors), error: failure }));
  await tidyArchive(run, finished);
  return resultOf(finished, { restoredPaths, errors: [failure, ...errors] });
}

/** Undoes items last to first and keeps going past one that cannot be undone. */
async function undoItems(
  run: Run,
  record: JournalRecord,
  opts: UndoOptions = {},
): Promise<{ restoredPaths: string[]; errors: JournalErrorInfo[] }> {
  const { journal } = run;
  const restoredPaths: string[] = [];
  const errors: JournalErrorInfo[] = [];
  for (const item of [...record.items].reverse()) {
    const wasApplied = record.completedSteps.includes(appliedStep(item));
    if (isManagedOperation(item.kind)) {
      const undone = await attempt(() => undoManagedItem(item, record, run, opts));
      if ("failure" in undone) {
        errors.push(undone.failure);
      } else if (undone.value === "reverted") {
        if (mappingOf(record, item)?.restoredAt === null) {
          const restoredAt = new Date().toISOString();
          await journal.updateBackupMapping(record.operationId, item.itemId, { restoredAt });
        }
        restoredPaths.push(placeOf(item));
      }
    } else if (item.kind === "restore") {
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
  if (errors.length === 0) {
    // While something is unclear a staging directory is evidence: it shows that
    // the new copy was never put in place.
    await removeStaging(run, record);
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
async function prepareItem(
  item: OperationItemPlan,
  record: JournalRecord,
  run: Run,
): Promise<void> {
  if (item.kind === "restore") {
    return;
  }
  if (isManagedOperation(item.kind)) {
    await stageManagedCopy(managedItemOf(item, record, run), run);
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
async function applyItem(item: OperationItemPlan, record: JournalRecord, run: Run): Promise<void> {
  if (item.kind === "restore") {
    await putBack(item, run);
    return;
  }
  if (isManagedOperation(item.kind)) {
    await installManagedCopy(managedItemOf(item, record, run), run);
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
  const p = pathModuleFor(run.os);
  for (const dirPath of new Set([p.dirname(to), p.dirname(from)])) {
    await syncDirectory(dirPath);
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
  const live = await computeTreeDigest(entryPath, {
    os: run.os,
    boundaryRealDirs: await readableDirs(run),
    ...SCAN_DIGEST_EXCLUSIONS,
  });
  return contentState(live, live.digest === treeDigest);
}

/** The archive can lie outside the boundaries if the state directory is a link. */
async function readableDirs(run: Run): Promise<string[]> {
  const realArchive = await run.fs.realpath(run.archiveDir).catch(() => null);
  return [...run.boundaries.real, ...(realArchive === null ? [] : [realArchive])];
}

function contentState(live: TreeDigestResult, matches: boolean): EntryState {
  if (!live.complete) {
    return {
      status: "changed",
      detail: `its content cannot be verified: ${live.incompleteReasons.join(", ")}`,
    };
  }
  return matches
    ? { status: "original", verified: true }
    : { status: "changed", detail: "its content differs" };
}

/** Like `inspectEntry`, for a place outside the archive; it must still be approved. */
async function inspectPlace(place: string, item: OperationItemPlan, run: Run): Promise<EntryState> {
  return (await isReachable(place, run)) ? inspectEntry(place, item, run) : { status: "absent" };
}

/** False when the entry is gone with its parent. Throws when it is not approved. */
async function isReachable(place: string, run: Run): Promise<boolean> {
  const parent = await verifyParent(place, run);
  if (parent.allowed) {
    return true;
  }
  // An unreadable parent is reported as not found too, which proves nothing.
  if (parent.reason === "not-found" && (await lstatOrNull(place, run)) === null) {
    return false;
  }
  throw new StepError("outside-boundary", `${place}: not inside an approved boundary any more`);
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
  const archivePaths = record.items.flatMap((item) => {
    if (!isManagedOperation(item.kind)) {
      return [backupPathOf(item)];
    }
    const { asidePath } = managedItemOf(item, record, run);
    return item.backupPath === null ? [asidePath] : [item.backupPath, asidePath];
  });
  for (const archivePath of archivePaths) {
    let dirPath = p.dirname(archivePath);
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

// --- deploy-managed and update-managed ---

/**
 * Journaled before the catalog is written to. Without it the catalog provably
 * knows nothing of the operation, so undoing it takes no catalog.
 */
const CATALOG_STEP = "catalog:recording";

/** A managed item with every path that its operation uses, all derivable again later. */
interface ManagedItem {
  item: OperationItemPlan;
  ref: OperationCatalogRef;
  /** The installed directory. */
  place: string;
  /** The new copy until it is put in place; in the same directory as `place`. */
  stagePath: string;
  /** Where the old copy goes, with its content; null when nothing is replaced. */
  previous: (ExpectedRevision & { backupPath: string }) | null;
  /** Where a rollback moves the new copy. */
  asidePath: string;
}

function stagingDirName(operationId: string, itemId: string): string {
  return `${STAGING_PREFIX}${operationId}-${itemId}`;
}

/** Where a staged copy still belongs to a running operation or to its recovery. */
const STAGING_STATES: ReadonlySet<OperationState> = new Set<OperationState>([
  "JOURNAL_PREPARED",
  "BACKUP_READY",
  "APPLYING",
  "FAILED",
]);

/**
 * The names of the directories that unfinished operations are staging copies in
 * right now, so that a scan does not report half a skill. Everything else with
 * the prefix is either a leftover, also of an operation that waits for a decision
 * of the user, or not the Hub's at all, and has to stay visible. The journal knows
 * of an operation before its staging directory exists.
 *
 * A journal that cannot be read hides nothing and does not stop a scan.
 */
export async function listPendingStagingDirNames(
  journal: Pick<OperationJournal, "list">,
): Promise<Set<string>> {
  const records = await journal.list().catch(() => []);
  return new Set(
    records
      .filter(({ state }) => STAGING_STATES.has(state))
      .flatMap(({ operationId, items }) =>
        items
          .filter(({ kind }) => isManagedOperation(kind))
          .map(({ itemId }) => stagingDirName(operationId, itemId)),
      ),
  );
}

function managedItemOf(
  item: OperationItemPlan,
  { operationId }: Pick<JournalRecord, "operationId">,
  run: Run,
): ManagedItem {
  const p = pathModuleFor(run.os);
  const { itemId, catalogRef: ref, backupPath } = item;
  const place = placeOf(item);
  if (ref === undefined || !MANAGED_ITEM_ID_PATTERN.test(itemId)) {
    throw new StepError("invalid-plan", `${place}: no usable catalog revision was planned`);
  }
  const isUpdate = item.kind === "update-managed";
  if (isUpdate && (backupPath === null || ref.previousTreeDigest === null)) {
    throw new StepError("invalid-plan", `${place}: no archive path was planned`);
  }
  return {
    item,
    ref,
    place,
    stagePath: p.join(p.dirname(place), stagingDirName(operationId, itemId)),
    previous:
      isUpdate && backupPath !== null && ref.previousTreeDigest !== null
        ? {
            backupPath,
            revisionId: ref.previousRevisionId ?? null,
            treeDigest: ref.previousTreeDigest,
          }
        : null,
    asidePath: p.join(run.archiveDir, "rolled-back", operationId, itemId),
  };
}

function requireCatalog(run: Run): OperationCatalog {
  if (run.catalog === null) {
    throw new StepError("catalog-unavailable", "no skill catalog is configured");
  }
  return run.catalog;
}

/** Like `inspectEntry`, for a directory whose content the catalog vouches for. */
async function inspectManaged(
  dirPath: string,
  expected: ExpectedRevision,
  run: Run,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<EntryState> {
  const stats = await lstatOrNull(dirPath, run);
  if (stats === null) {
    return { status: "absent" };
  }
  if (!stats.isDirectory()) {
    return { status: "changed", detail: "it is not a directory" };
  }
  const { matches, live } = await verifyManagedCopy(dirPath, expected, {
    os: run.os,
    boundaryRealDirs: await readableDirs(run),
    catalog: run.catalog,
    fresh,
  });
  return contentState(live, matches);
}

async function expectManaged(dirPath: string, expected: ExpectedRevision, run: Run): Promise<void> {
  const state = await inspectManaged(dirPath, expected, run);
  if (state.status !== "original") {
    throw new StepError("target-changed", `${dirPath}: the directory ${describeEntry(state)}`);
  }
}

/** A staged copy has never been used, so it holds the revision and nothing else. */
async function expectStaged({ stagePath, ref }: ManagedItem, run: Run): Promise<void> {
  const state = await inspectManaged(stagePath, ref, run, { fresh: true });
  if (state.status !== "original") {
    throw new StepError("staging-changed", `${stagePath}: the directory ${describeEntry(state)}`);
  }
}

/**
 * Writes the revision out beside its target, as copies and never as links into
 * the object store. Changes nothing that exists. The catalog is opened for
 * writing here, so a suspended one is noticed before anything is replaced.
 */
async function stageManagedCopy(managed: ManagedItem, run: Run): Promise<void> {
  const { ref, place, stagePath, previous } = managed;
  if (previous !== null) {
    await ensureArchiveParent(previous.backupPath, run);
    await expectVacant(previous.backupPath, run);
  }
  await expectWritableParent(place, run);
  // Loaded on demand: it brings SQLite along, which no other operation needs.
  const { extractSkillToDirectory } = await import("../catalog/adopt.js");
  await requireCatalog(run).withLockedCatalog(({ objectStore }) =>
    // Digests what it has written, and removes it again unless it matches.
    extractSkillToDirectory(objectStore, ref.treeDigest, stagePath, { os: run.os }),
  );
  if (previous !== null && run.os !== "win32") {
    // An update must not open up a directory that the user keeps private.
    await nodeFs.chmod(stagePath, (await run.fs.lstat(place)).mode & 0o777);
  }
}

/** Puts the staged copy in place and verifies the result on disk. */
async function installManagedCopy(managed: ManagedItem, run: Run): Promise<void> {
  const { ref, place, stagePath, previous } = managed;
  await expectWritableParent(place, run);
  await expectStaged(managed, run);
  if (previous === null) {
    await moveEntry(stagePath, place, run);
  } else {
    await expectInsideArchive(previous.backupPath, run);
    await expectManaged(place, previous, run);
    await moveEntry(place, previous.backupPath, run);
    try {
      // An edit made just before the move is in the backup now, not in place.
      await expectManaged(previous.backupPath, previous, run);
      await moveEntry(stagePath, place, run);
    } catch (error) {
      // At once, so that the skill is missing no longer than necessary. If even
      // that fails, the undo that follows tries again and reports it.
      await moveEntry(previous.backupPath, place, run).catch(() => undefined);
      throw error;
    }
  }
  await expectManaged(place, ref, run);
}

/**
 * How the files of a managed operation stand:
 *
 * - `unrelated`: it never got to change them, whatever is there now.
 * - `reverted`: they are as they were before it.
 * - `applied`: the new copy is in place, unchanged.
 * - `interrupted`: the old copy is in the archive and nothing is in its place.
 *
 * Throws for everything else, in particular for a copy that was edited since.
 */
type ManagedState = "unrelated" | "reverted" | "applied" | "interrupted";

async function judgeManagedItem(
  managed: ManagedItem,
  record: JournalRecord,
  run: Run,
): Promise<ManagedState> {
  // Nothing is moved before that state is durable.
  if (!record.history.some(({ state }) => state === "APPLYING")) {
    return "unrelated";
  }
  const { ref, place, stagePath, previous } = managed;
  const inspect = async (expected: ExpectedRevision): Promise<EntryState> =>
    (await isReachable(place, run)) ? inspectManaged(place, expected, run) : { status: "absent" };
  const here = await inspect(ref);
  // Putting the copy in place takes the staging directory away.
  const isStaged = (await lstatOrNull(stagePath, run)) !== null;
  const changed = (state: EntryState) =>
    new StepError(
      "target-changed",
      `${place}: the installed copy ${describeEntry(state)}, so it was left alone`,
    );

  if (previous === null) {
    if (isStaged) {
      return "unrelated";
    }
    if (here.status === "changed") {
      throw changed(here);
    }
    return here.status === "absent" ? "reverted" : "applied";
  }

  const { backupPath } = previous;
  const backup = await inspectManaged(backupPath, previous, run);
  if (backup.status === "absent") {
    if (isStaged && here.status !== "absent") {
      return "unrelated";
    }
    if ((await inspect(previous)).status === "original") {
      return "reverted";
    }
  }
  if (backup.status !== "original") {
    throw new StepError(
      backup.status === "absent" ? "backup-missing" : "backup-changed",
      `${place}: the installed copy ${describeEntry(here)}, ` +
        `while its backup ${backupPath} ${describeEntry(backup)}`,
    );
  }
  if (here.status === "changed") {
    throw changed(here);
  }
  return here.status === "absent" ? "interrupted" : "applied";
}

async function classifyManagedItem(
  item: OperationItemPlan,
  record: JournalRecord,
  run: Run,
): Promise<ItemOutcome> {
  const state = await judgeManagedItem(managedItemOf(item, record, run), record, run);
  return { status: state === "applied" || state === "interrupted" ? state : "untouched" };
}

/**
 * Takes a managed item back, on disk and in the catalog. The record is checked
 * before any file is moved and changed only afterwards, all under the catalog
 * lock, and every step can be repeated after a crash.
 */
async function undoManagedItem(
  item: OperationItemPlan,
  record: JournalRecord,
  run: Run,
  { catalogUntouched = false }: UndoOptions,
): Promise<UndoOutcome> {
  const managed = managedItemOf(item, record, run);
  const state = await judgeManagedItem(managed, record, run);
  if (state === "unrelated") {
    return "untouched";
  }
  const moves = state !== "reverted";
  if (catalogUntouched || !record.completedSteps.includes(CATALOG_STEP)) {
    if (moves) {
      await revertManagedFiles(managed, run);
    }
    return moves ? "reverted" : "untouched";
  }
  const realPlace = await realPlaceOf(managed.place, run);
  return requireCatalog(run).withLockedCatalog(async ({ store }) => {
    const revertRecord =
      managed.previous === null
        ? planRecordRemoval(managed, record, store, moves ? realPlace : null)
        : planRecordRevert(managed, record, store, moves);
    if (moves) {
      await revertManagedFiles(managed, run);
    }
    if (revertRecord !== null) {
      store.transaction(revertRecord);
    }
    return moves || revertRecord !== null ? "reverted" : "untouched";
  });
}

/** Moves the new copy into the archive and the old one, if any, back in place. */
async function revertManagedFiles(managed: ManagedItem, run: Run): Promise<void> {
  const { ref, place, previous, asidePath } = managed;
  await expectWritableParent(place, run);
  const hasCopy = (await lstatOrNull(place, run)) !== null;
  const returnCopy = () => moveEntry(asidePath, place, run).catch(() => undefined);
  if (hasCopy) {
    await ensureArchiveParent(asidePath, run);
    await moveEntry(place, asidePath, run);
    try {
      // An edit made just before the move must not vanish into the archive.
      await expectManaged(asidePath, ref, run);
    } catch (error) {
      await returnCopy();
      throw error;
    }
  }
  if (previous === null) {
    return;
  }
  try {
    await expectInsideArchive(previous.backupPath, run);
    await moveEntry(previous.backupPath, place, run);
  } catch (error) {
    if (hasCopy) {
      // Better the new version than none until the rollback is tried again.
      await returnCopy();
    }
    throw error;
  }
  await expectManaged(place, previous, run);
}

/** Best effort: a leftover is only untidy, and its name is never used again. */
async function removeStaging(run: Run, record: JournalRecord): Promise<void> {
  for (const item of record.items.filter(({ kind }) => isManagedOperation(kind))) {
    try {
      const { stagePath } = managedItemOf(item, record, run);
      if (
        (await verifyParent(stagePath, run)).allowed &&
        (await lstatOrNull(stagePath, run))?.isDirectory()
      ) {
        await run.fs.removeTree(stagePath);
      }
    } catch {
      // Reported by the next scan as what it is, a directory of that name.
    }
  }
}

/**
 * The id of the record that a deployment creates. Derived, so that recovery and
 * rollback find exactly that record without having been told its id.
 */
function deployedInstallationId(operationId: string, itemId: string): string {
  const hex = sha256Hex(`${operationId}\0${itemId}`);
  // A version 8 UUID, the one meant for values made by the application.
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function recordChanged({ place }: ManagedItem): StepError {
  return new StepError(
    "catalog-changed",
    `${place}: the catalog record of this installation was changed by something else`,
  );
}

/** Whether the record says that what this operation installed is what is there. */
function namesInstalled(row: ManagedInstallationDto, { ref }: ManagedItem): boolean {
  return row.installedRevisionId === ref.revisionId && row.installedTreeDigest === ref.treeDigest;
}

function namesPrevious(row: ManagedInstallationDto, { ref }: ManagedItem): boolean {
  return (
    row.installedRevisionId === ref.previousRevisionId &&
    row.installedTreeDigest === ref.previousTreeDigest
  );
}

/**
 * Enters every item into the catalog, all or none. Repeating it after a crash
 * finds the records as they should be and changes nothing.
 */
async function recordInstallations(
  run: Run,
  record: JournalRecord,
  /** Called once the catalog is locked and open, right before it is written to. */
  onOpened?: () => void,
): Promise<ManagedInstallationDto[]> {
  const entries: { managed: ManagedItem; realPath: string }[] = [];
  for (const item of record.items) {
    const managed = managedItemOf(item, record, run);
    entries.push({ managed, realPath: await run.fs.realpath(managed.place) });
  }
  return requireCatalog(run).withLockedCatalog(async ({ store }) => {
    onOpened?.();
    return store.transaction(() =>
      entries.map(({ managed, realPath }) =>
        managed.previous === null
          ? recordDeployment(managed, record, store, realPath)
          : recordUpdate(managed, record, store, realPath, run.os),
      ),
    );
  });
}

function recordDeployment(
  managed: ManagedItem,
  { operationId }: JournalRecord,
  store: CatalogStore,
  realPath: string,
): ManagedInstallationDto {
  const { ref, place, item } = managed;
  const installationId = deployedInstallationId(operationId, item.itemId);
  const existing = store.getInstallation(installationId);
  if (existing !== null) {
    if (!namesInstalled(existing, managed)) {
      throw recordChanged(managed);
    }
    return existing;
  }
  const now = new Date().toISOString();
  const installation = store.createInstallation({
    installationId,
    skillId: ref.skillId,
    installedRevisionId: ref.revisionId,
    installedTreeDigest: ref.treeDigest,
    lexicalPath: place,
    realPath,
    rootId: ref.rootId,
    platformId: ref.platformId,
    scope: ref.scope,
    deployMode: "copy",
    markerNonce: ref.markerNonce,
    driftState: "current",
    lastVerifiedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  store.recordEvent({
    eventType: "installation_managed",
    skillId: ref.skillId,
    revisionId: ref.revisionId,
    detail: {
      installationId,
      deployMode: installation.deployMode,
      treeDigest: ref.treeDigest,
      operationId,
    },
    now,
  });
  return installation;
}

function recordUpdate(
  managed: ManagedItem,
  { operationId }: JournalRecord,
  store: CatalogStore,
  realPath: string,
  os: SupportedOs,
): ManagedInstallationDto {
  const { ref } = managed;
  const existing = store.getInstallation(ref.installationId ?? "");
  if (
    existing === null ||
    normalizePathForId(existing.realPath, os) !== normalizePathForId(realPath, os)
  ) {
    throw recordChanged(managed);
  }
  if (namesInstalled(existing, managed)) {
    return existing;
  }
  if (!namesPrevious(existing, managed)) {
    throw recordChanged(managed);
  }
  const now = new Date().toISOString();
  setRevision(store, existing, {
    revisionId: ref.revisionId,
    treeDigest: ref.treeDigest,
    markerNonce: ref.markerNonce,
    operationId,
    now,
  });
  return store.getInstallation(existing.installationId) ?? existing;
}

function setRevision(
  store: CatalogStore,
  existing: ManagedInstallationDto,
  to: {
    revisionId: string;
    treeDigest: string;
    markerNonce: string | null;
    operationId: string;
    now: string;
    rolledBack?: true;
  },
): void {
  const { installationId } = existing;
  store.updateInstallationRevision(installationId, {
    installedRevisionId: to.revisionId,
    installedTreeDigest: to.treeDigest,
    markerNonce: to.markerNonce,
    // The content was digested right before, under the operation lock.
    driftState: "current",
    // It is another directory now, whose marker nobody has checked yet.
    lastMarkerStatus: null,
    lastVerifiedAt: to.now,
    updatedAt: to.now,
  });
  store.recordEvent({
    eventType: "installation_updated",
    skillId: existing.skillId,
    revisionId: to.revisionId,
    detail: {
      installationId,
      previousRevisionId: existing.installedRevisionId,
      previousTreeDigest: existing.installedTreeDigest,
      treeDigest: to.treeDigest,
      operationId: to.operationId,
      ...(to.rolledBack === true ? { rolledBack: true } : {}),
    },
    now: to.now,
  });
}

/** Null when there is no record to remove. Throws when it no longer is this operation's. */
function planRecordRemoval(
  managed: ManagedItem,
  { operationId, history }: JournalRecord,
  store: CatalogStore,
  /** Set when the directory there is about to be moved. */
  realPlace: string | null,
): (() => void) | null {
  const { ref, item } = managed;
  const installationId = deployedInstallationId(operationId, item.itemId);
  const row = store.getInstallation(installationId);
  if (row === null) {
    // The files go before the record, so once committed only the user can have
    // removed it, by forgetting the installation. An interrupted deployment may
    // have none yet. Either way the directory is not ours if someone else manages it.
    const wasForgotten = history.some(({ state }) => state === "COMMITTED");
    if (
      realPlace !== null &&
      (wasForgotten || store.findInstallationByRealPath(realPlace) !== null)
    ) {
      throw recordChanged(managed);
    }
    return null;
  }
  if (!namesInstalled(row, managed)) {
    throw recordChanged(managed);
  }
  return () => {
    store.deleteInstallation(installationId);
    store.recordEvent({
      eventType: "installation_removed",
      skillId: ref.skillId,
      revisionId: ref.revisionId,
      detail: { installationId, treeDigest: ref.treeDigest, operationId, rolledBack: true },
      now: new Date().toISOString(),
    });
  };
}

/** Null when the record already names the previous revision. */
function planRecordRevert(
  managed: ManagedItem,
  { operationId }: JournalRecord,
  store: CatalogStore,
  /** Whether files are about to be moved, which needs a record that agrees. */
  moves: boolean,
): (() => void) | null {
  const { ref } = managed;
  const row = store.getInstallation(ref.installationId ?? "");
  if (row !== null && namesInstalled(row, managed)) {
    return () =>
      setRevision(store, row, {
        revisionId: ref.previousRevisionId ?? row.installedRevisionId,
        treeDigest: ref.previousTreeDigest ?? row.installedTreeDigest,
        markerNonce: ref.previousMarkerNonce ?? null,
        operationId,
        now: new Date().toISOString(),
        rolledBack: true,
      });
  }
  if (moves && (row === null || !namesPrevious(row, managed))) {
    throw recordChanged(managed);
  }
  return null;
}

/**
 * Writes the auxiliary markers and returns what went wrong. The installations
 * are managed either way, since the catalog alone decides about that.
 */
async function writeMarkers(
  record: JournalRecord,
  installations: readonly ManagedInstallationDto[],
): Promise<string[]> {
  const warnings: string[] = [];
  for (const [index, installation] of installations.entries()) {
    const { markerNonce } = installation;
    if (record.items[index]?.catalogRef?.writeMarker !== true || markerNonce === null) {
      continue;
    }
    try {
      // By real path: a link swapped in meanwhile must not receive the marker.
      await writeHubManagedMarker(installation.realPath, {
        schemaVersion: 1,
        skillId: installation.skillId,
        installationId: installation.installationId,
        markerNonce,
        installedTreeDigest: installation.installedTreeDigest,
        createdAt: installation.updatedAt,
      });
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      warnings.push(
        `${installation.lexicalPath}: managed, but the marker file could not be written ` +
          `(${code ?? message})`,
      );
    }
  }
  return warnings;
}
