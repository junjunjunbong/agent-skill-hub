import { z } from "zod";
import type {
  JournalRecord,
  OperationExecutionResult,
  OperationKind,
  OperationPlan,
  RecoveryReport,
} from "../../shared/contracts/operations.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import { SUPPORTED_OS } from "../../shared/os.js";
import type { PermissionPolicyStore } from "../policy/permissions.js";
import type { AppContext } from "../storage/app-context.js";
import type { FileLockOptions } from "../storage/atomic.js";
import { resolveLiveBoundaries } from "../storage/boundary.js";
import {
  executePlan,
  recoverPendingOperations,
  rollbackOperation,
  type OperationEnvironment,
  type OperationFs,
  type OperationHooks,
  type RecoveryResult,
} from "./executor.js";
import { operationItemSchema, operationKindSchema, type OperationJournal } from "./journal.js";
import { planOperation } from "./planner.js";

/** Plans kept for a later apply; the oldest is dropped beyond this. */
export const MAX_STORED_PLANS = 50;

/** Shape check for a plan that comes back from a file. Its digest is checked by preflight. */
export const operationPlanSchema: z.ZodType<OperationPlan> = z.strictObject({
  schemaVersion: z.literal(1),
  planId: z.string().min(1),
  planDigest: z.string().min(1),
  createdAt: z.string(),
  expiresAt: z.string(),
  snapshotId: z.string(),
  os: z.enum(SUPPORTED_OS),
  policyVersion: z.number(),
  kind: operationKindSchema,
  items: z.array(operationItemSchema),
  riskLevel: z.enum(["low", "medium", "high"]),
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
  dryRunOnly: z.boolean(),
});

export type OperationServiceErrorCode = "plan-not-found" | "invalid-plan";

export class OperationServiceError extends Error {
  constructor(
    readonly code: OperationServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OperationServiceError";
  }
}

interface RefreshableList<T> {
  list(): readonly T[];
  /** Rereads the list from disk; without it, `list()` has to be current already. */
  refresh?(): Promise<void>;
}

export interface OperationServiceDeps {
  context: AppContext;
  journal: OperationJournal;
  permissions: PermissionPolicyStore;
  /** `ProjectsManager` and `ApprovedRootStore` satisfy these. */
  projects: RefreshableList<{ id?: string; path: string }>;
  approvedRoots: RefreshableList<{ path: string; realPath?: string }>;
  getSnapshot: () => ScanSnapshot | null | Promise<ScanSnapshot | null>;
  /** Replaceable in tests. */
  fs?: OperationFs;
  hooks?: OperationHooks;
  lock?: FileLockOptions;
}

/** Targets are named by the ids of the snapshot or journal, never by path. */
export interface PlanRequest {
  kind: OperationKind;
  selectedInstanceIds?: readonly string[] | undefined;
  restoreOperationId?: string | undefined;
  restoreItemIds?: readonly string[] | undefined;
  /** Marks a plan that is only for reading and can never be applied. */
  dryRunOnly?: boolean | undefined;
}

export interface ApplyRequest {
  /** A plan this service made earlier. */
  planId?: string;
  /** A plan from elsewhere, such as a file written by the CLI. Wins over `planId`. */
  plan?: unknown;
  expectedPlanDigest: string;
  confirm: boolean;
}

const PERMISSIONS_RECOVERED =
  "permissions.json was corrupted, backed up, and reset to empty; " +
  "no operations are authorized until grants are recreated";

/**
 * The one way to plan, apply and undo operations, shared by the HTTP API and
 * the CLI so both enforce the same rules. Permissions and approved locations
 * are read from disk again for every call, since another process sharing this
 * home may have revoked them.
 */
export class OperationService {
  private readonly plans = new Map<string, OperationPlan>();
  /** The store reports this once, but it stays relevant until grants exist again. */
  private permissionsRecovered = false;

  constructor(private readonly deps: OperationServiceDeps) {}

  /** Changes nothing. A refused request yields a plan that lists its blockers. */
  async plan(request: PlanRequest): Promise<OperationPlan> {
    const { context, journal } = this.deps;
    const {
      policy,
      projectPaths,
      approvedRootPaths,
      projects,
      approvedRoots,
      permissionsRecovered,
    } = await this.loadAuthority();
    const { kind, selectedInstanceIds, restoreOperationId, restoreItemIds, dryRunOnly } = request;
    const plan = planOperation({
      snapshot: await this.deps.getSnapshot(),
      kind,
      ...(selectedInstanceIds === undefined ? {} : { selectedInstanceIds }),
      ...(restoreOperationId === undefined ? {} : { restoreOperationId }),
      ...(restoreItemIds === undefined ? {} : { restoreItemIds }),
      ...(dryRunOnly === undefined ? {} : { dryRunOnly }),
      ...(kind === "restore" ? { journalRecords: await journal.list() } : {}),
      archiveDir: context.archiveDir,
      policy,
      boundaries: await resolveLiveBoundaries({
        homeDir: context.homeDir,
        os: context.os,
        projectPaths,
        approvedRootPaths,
        projects,
        approvedRoots,
      }),
      projects,
      approvedRoots,
      extraWarnings: permissionsRecovered ? [PERMISSIONS_RECOVERED] : [],
    });
    this.plans.set(plan.planId, plan);
    for (const planId of this.plans.keys()) {
      if (this.plans.size <= MAX_STORED_PLANS) {
        break;
      }
      this.plans.delete(planId);
    }
    return plan;
  }

  getPlan(planId: string): OperationPlan | null {
    return this.plans.get(planId) ?? null;
  }

  /** See `executePlan` for what the possible results mean. */
  async apply(request: ApplyRequest): Promise<OperationExecutionResult> {
    const { expectedPlanDigest, confirm } = request;
    return executePlan({
      ...this.environment(),
      plan: this.resolvePlan(request),
      expectedPlanDigest,
      confirm,
    });
  }

  /**
   * Needs current grants, like applying does: `restore-owned` to put an entry
   * back, and `archive-owned` or `unlink-owned` to undo a restore, whichever the
   * original operation needed. Without them the result says `permission-denied`
   * and the journal stays as it is. See `rollbackOperation`.
   */
  rollback(operationId: string): Promise<OperationExecutionResult> {
    return rollbackOperation({ ...this.environment(), operationId });
  }

  journalHealth(): Promise<RecoveryReport> {
    return this.deps.journal.inspectHealth();
  }

  /** Readable records, newest first; `journalHealth` names the unreadable ones. */
  listJournal(): Promise<JournalRecord[]> {
    return this.deps.journal.list();
  }

  recover(): Promise<RecoveryResult> {
    return recoverPendingOperations(this.environment());
  }

  /** Moves a corrupted record aside. Only for an explicit decision by the user. */
  quarantineCorrupt(fileName: string): Promise<string> {
    const { journal, lock } = this.deps;
    return journal.withOperationLock(() => journal.quarantineCorruptFile(fileName), lock);
  }

  private resolvePlan({ planId, plan }: ApplyRequest): OperationPlan {
    if (plan !== undefined) {
      const parsed = operationPlanSchema.safeParse(plan);
      if (!parsed.success) {
        throw new OperationServiceError(
          "invalid-plan",
          `not a valid operation plan: ${z.prettifyError(parsed.error)}`,
        );
      }
      return parsed.data;
    }
    const stored = planId === undefined ? null : this.getPlan(planId);
    if (stored === null) {
      throw new OperationServiceError(
        "plan-not-found",
        "no such plan; it may have been dropped or belong to an earlier session, so plan again",
      );
    }
    return stored;
  }

  private async loadAuthority() {
    const { permissions, projects, approvedRoots } = this.deps;
    await projects.refresh?.();
    await approvedRoots.refresh?.();
    const projectRecords = projects.list();
    const approvedRecords = approvedRoots.list();
    const { policy, recoveredFromCorruption } = await permissions.load();
    if (recoveredFromCorruption && !this.permissionsRecovered) {
      // Not only in the next plan: an apply or rollback can be what notices it.
      process.emitWarning(PERMISSIONS_RECOVERED);
    }
    this.permissionsRecovered =
      recoveredFromCorruption || (this.permissionsRecovered && policy.grants.length === 0);
    return {
      policy,
      permissionsRecovered: this.permissionsRecovered,
      projectPaths: projectRecords.map((project) => project.path),
      approvedRootPaths: approvedRecords.map((root) => root.path),
      projects: projectRecords.filter(
        (record): record is { id: string; path: string } => typeof record.id === "string",
      ),
      approvedRoots: approvedRecords.filter(
        (record): record is { path: string; realPath: string } =>
          typeof record.realPath === "string",
      ),
    };
  }

  private environment(): OperationEnvironment {
    const { context, journal, fs, hooks, lock } = this.deps;
    return {
      journal,
      homeDir: context.homeDir,
      archiveDir: context.archiveDir,
      os: context.os,
      loadAuthority: () => this.loadAuthority(),
      ...(fs === undefined ? {} : { fs }),
      ...(hooks === undefined ? {} : { hooks }),
      ...(lock === undefined ? {} : { lock }),
    };
  }
}
