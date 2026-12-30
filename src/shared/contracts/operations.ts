import type { SupportedOs } from "../os.js";
import type { InstanceLinkType, SkillOwnershipKind, WriteAuthority } from "./skills.js";

/**
 * Local filesystem operations: the safe ones of Phase 7B, and the two of
 * Phase 8 that write a catalog revision to disk, always as a copy.
 */
export type OperationKind =
  | "unlink-symlink"
  | "remove-broken-symlink"
  | "archive"
  | "restore"
  | "deploy-managed"
  | "update-managed";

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

/** What a managed operation installs, and what it expects the catalog to say before. */
export interface OperationCatalogRef {
  skillId: string;
  revisionId: string;
  treeDigest: string;
  /** Present on update-managed; null on new deploy-managed. */
  installationId: string | null;
  /** Whether to write the auxiliary .hub-managed.json marker file. */
  writeMarker: boolean;
  /** Expected prior installed tree digest on update-managed; null on deploy-managed. */
  previousTreeDigest: string | null;
  /** Target root id / platform id / scope metadata for managed_installations row. */
  rootId: string | null;
  platformId: string | null;
  scope: "global" | "project" | "custom";
  /** Pre-generated marker nonce bound into the plan digest when writeMarker is true. */
  markerNonce: string | null;
  /**
   * Set on update-managed, so that a rollback can put the exact record back:
   * several revisions of one skill may share a tree digest.
   */
  previousRevisionId?: string | null;
  /** Set on update-managed; null when the installation had no marker. */
  previousMarkerNonce?: string | null;
}

export interface OperationItemPlan {
  itemId: string;
  kind: OperationKind;
  target: TargetExpectation;
  /**
   * Destination path (archive path for archive, original path for restore, null
   * for unlink, the installed directory itself for the managed kinds).
   */
  destinationPath: string | null;
  /** Backup path created prior to mutation (for rollback). */
  backupPath: string | null;
  affectedInstanceIds: string[];
  affectedPlatformIds: string[];
  unknownExternalDependents: boolean;
  warnings: string[];
  /** Present on deploy-managed and update-managed, and on no other kind. */
  catalogRef?: OperationCatalogRef;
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
