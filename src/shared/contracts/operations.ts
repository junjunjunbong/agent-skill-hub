import type { SupportedOs } from "../os.js";
import type { InstanceLinkType, SkillOwnershipKind, WriteAuthority } from "./skills.js";

/** Initial safe Phase 7B local filesystem operations (plan §17 Phase 7). */
export type OperationKind = "unlink-symlink" | "remove-broken-symlink" | "archive" | "restore";

/** Crash-recoverable operation journal lifecycle (Astra §4.2). */
export type OperationState =
  | "PLANNED"
  | "PREFLIGHTED"
  | "CONFIRMED"
  | "JOURNAL_PREPARED"
  | "BACKUP_READY"
  | "APPLYING"
  | "VERIFIED"
  | "COMMITTED"
  | "FAILED"
  | "RECOVERY_REQUIRED"
  | "ROLLED_BACK"
  | "ROLLBACK_BLOCKED";

/** Explicit local permission grants separating read access from write/export (Astra §5.2). */
export type OperationPermission =
  | "scan"
  | "read-content"
  | "export-content"
  | "install-managed"
  | "update-managed"
  | "unlink-owned"
  | "archive-owned"
  | "restore-owned";

export type OperationRiskLevel = "low" | "medium" | "high";

export interface TargetExpectation {
  instanceId: string | null;
  lexicalPath: string;
  resolvedPath: string | null;
  linkType: InstanceLinkType;
  symlinkTarget: string | null;
  /** Full canonical package digest when complete; null if link/broken/uncomputed. */
  treeDigest: string | null;
  skillMdHash: string | null;
  rootId: string | null;
  ownership: SkillOwnershipKind;
  writeAuthority: WriteAuthority;
}

export interface OperationItemPlan {
  itemId: string;
  kind: OperationKind;
  target: TargetExpectation;
  /** Destination path (archive path for archive, original path for restore, null for unlink). */
  destinationPath: string | null;
  /** Backup path created prior to mutation (for rollback). */
  backupPath: string | null;
  affectedInstanceIds: string[];
  affectedPlatformIds: string[];
  unknownExternalDependents: boolean;
  warnings: string[];
}

export interface OperationPlan {
  schemaVersion: 1;
  planId: string;
  /** SHA-256 over canonical serialized plan contents (bound at confirmation time). */
  planDigest: string;
  createdAt: string;
  expiresAt: string;
  snapshotId: string;
  os: SupportedOs;
  policyVersion: number;
  kind: OperationKind;
  items: OperationItemPlan[];
  riskLevel: OperationRiskLevel;
  blockers: string[];
  warnings: string[];
  dryRunOnly: boolean;
}

export interface BackupMappingRecord {
  itemId: string;
  sourcePath: string;
  backupPath: string;
  restoredAt: string | null;
  linkType: InstanceLinkType;
  symlinkTarget: string | null;
  treeDigest: string | null;
}

export interface JournalStateTransition {
  state: OperationState;
  at: string;
  note?: string;
}

export interface JournalErrorInfo {
  code: string;
  message: string;
}

export interface JournalRecord {
  schemaVersion: 1;
  operationId: string;
  planId: string;
  planDigest: string;
  kind: OperationKind;
  state: OperationState;
  createdAt: string;
  updatedAt: string;
  items: OperationItemPlan[];
  completedSteps: string[];
  backupMappings: BackupMappingRecord[];
  error: JournalErrorInfo | null;
  history: JournalStateTransition[];
}

export interface OperationExecutionResult {
  operationId: string;
  state: OperationState;
  journal: JournalRecord;
  changedPaths: string[];
  restoredPaths: string[];
  errors: JournalErrorInfo[];
}

export interface RecoveryReport {
  suspended: boolean;
  corruptedFiles: string[];
  pendingOperations: Array<{
    operationId: string;
    state: OperationState;
    updatedAt: string;
    actionRequired: string;
  }>;
}
