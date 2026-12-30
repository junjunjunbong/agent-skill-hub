import type { SkillOwnershipKind, TreeDigestManifestEntry } from "./skills.js";

/**
 * Frozen shared contracts for Phase 8 (Managed Catalog · SQLite · Immutable Revisions).
 *
 * Separates portable catalog entities (`skills`, `skill_revisions`, `sources` without
 * `localOrigin`) from machine-local state (`managed_installations`, `object_refs`,
 * `catalog_events`, `catalog_meta`) so Phase 11 remote sync never leaks local paths
 * or ownership records.
 */

export const CATALOG_SCHEMA_VERSION = 2;
export const CATALOG_MANIFEST_FORMAT_VERSION = 1;

/** Default safety caps for importing a skill package into the content-addressed store. */
export const DEFAULT_MAX_CATALOG_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_CATALOG_ENTRIES = 10_000;

/**
 * Regenerable cache directories excluded from catalog import and drift checks.
 * Both import and drift verification MUST pass these exact sets so their digests agree.
 */
export const CATALOG_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
]);

/** Regenerable OS metadata files excluded from catalog import and drift checks. */
export const CATALOG_EXCLUDED_FILE_NAMES: ReadonlySet<string> = new Set([".DS_Store"]);

/**
 * Auxiliary files excluded only at the package root during catalog import and
 * drift checks so writing `.hub-managed.json` never makes a copy look drifted,
 * while a nested file with the same name stays covered by the digest.
 */
export const CATALOG_EXCLUDED_ROOT_FILE_NAMES: ReadonlySet<string> = new Set([".hub-managed.json"]);

/**
 * Heavy or VCS directories refused by default on catalog import rather than
 * silently dropped or copied into the immutable object store.
 */
export const CATALOG_REJECTED_DIR_NAMES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
]);

/**
 * Runtime environment directories that skills may create locally after install.
 * Still rejected on Import (never stored in objects/), but excluded from live
 * drift and update/rollback content comparisons and reported as diagnostics.
 */
export const CATALOG_RUNTIME_DIR_NAMES: ReadonlySet<string> = new Set([
  ".venv",
  "venv",
  "node_modules",
]);

export type CatalogLifecycleState = "active" | "retired";
export type CatalogTrustState = "local-trusted" | "quarantined" | "reviewed";
/** Phase 8 deploys by copy only; direct writable symlinks into objects/ are forbidden. */
export type CatalogDeployMode = "copy" | "adopted-in-place";

export type InstallationDriftState =
  | "current"
  | "drifted"
  | "missing"
  | "unverified"
  | "replaced";

export type CatalogSourceKind = SkillOwnershipKind | "external-repository";

export type CatalogEventType =
  | "catalog_initialized"
  | "catalog_migrated"
  | "catalog_suspended"
  | "skill_created"
  | "skill_retired"
  | "revision_imported"
  | "installation_managed"
  | "installation_updated"
  | "installation_removed"
  | "installation_forgotten"
  | "installation_accepted"
  | "drift_detected"
  | "fake_marker_detected"
  | "fsck_completed";

/** Auxiliary on-disk marker written alongside a DB-authoritative managed installation. */
export interface HubManagedMarkerPayload {
  schemaVersion: 1;
  skillId: string;
  installationId: string;
  markerNonce: string;
  installedTreeDigest: string;
  createdAt: string;
}

export interface CatalogSourceDto {
  sourceId: string;
  kind: CatalogSourceKind;
  upstreamRef: string | null;
  /** Local-only origin path; MUST be stripped before any future remote sync. */
  localOrigin: string | null;
  trustState: CatalogTrustState;
  createdAt: string;
}

export interface CatalogSkillDto {
  skillId: string;
  slug: string;
  displayName: string;
  lifecycleState: CatalogLifecycleState;
  headRevisionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogSkillSummaryDto extends CatalogSkillDto {
  headRevision: CatalogRevisionDto | null;
  revisionCount: number;
  installationCount: number;
  driftCounts: Record<InstallationDriftState, number>;
}

export interface CatalogRevisionDto {
  revisionId: string;
  skillId: string;
  /** Sorted parent revision IDs (0, 1, or N for future 3-way merge DAGs). */
  parentRevisionIds: string[];
  treeDigest: string;
  manifestFormat: 1;
  skillMdHash: string;
  fileCount: number;
  totalBytes: number;
  entryName: string;
  hasScripts: boolean;
  hasHooks: boolean;
  hasMcpConfig: boolean;
  sourceId: string | null;
  note: string | null;
  createdAt: string;
}

export interface CatalogRevisionManifestDto {
  formatVersion: 1;
  algorithm: "sha256";
  treeDigest: string;
  entries: TreeDigestManifestEntry[];
}

export type InstallationMarkerStatus = "verified" | "missing" | "mismatch" | "not-expected";

export interface ManagedInstallationDto {
  installationId: string;
  skillId: string;
  installedRevisionId: string;
  installedTreeDigest: string;
  lexicalPath: string;
  realPath: string;
  rootId: string | null;
  platformId: string | null;
  scope: "global" | "project" | "custom";
  deployMode: CatalogDeployMode;
  markerNonce: string | null;
  /** Last persisted auxiliary marker check status (schema v2; dedupes mismatch events). */
  lastMarkerStatus?: InstallationMarkerStatus | null;
  driftState: InstallationDriftState;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogEventDto {
  eventId: number;
  eventType: CatalogEventType;
  skillId: string | null;
  revisionId: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface CatalogHealthDto {
  initialized: boolean;
  suspended: boolean;
  suspendReason: string | null;
  schemaVersion: number | null;
  deviceId: string | null;
  skillCount: number;
  revisionCount: number;
  installationCount: number;
  objectCount: number;
  totalObjectBytes: number;
}

export interface CatalogFsckIssueDto {
  code:
    | "db-integrity-failed"
    | "head-revision-mismatch"
    | "missing-manifest"
    | "manifest-digest-mismatch"
    | "manifest-invalid"
    | "missing-object"
    | "object-size-mismatch"
    | "object-digest-mismatch"
    | "orphan-object"
    | "orphan-manifest";
  severity: "error" | "warning";
  subject: string;
  message: string;
}

export interface CatalogFsckReportDto {
  ok: boolean;
  checkedAt: string;
  checkedRevisions: number;
  checkedManifests: number;
  checkedObjects: number;
  orphanObjectDigests: string[];
  orphanManifestDigests: string[];
  issues: CatalogFsckIssueDto[];
}

export interface CatalogImportRequest {
  instanceId: string;
  skillId?: string;
  slug?: string;
  displayName?: string;
  note?: string;
  confirm: true;
}

export interface CatalogImportResult {
  skill: CatalogSkillDto;
  revision: CatalogRevisionDto;
  source: CatalogSourceDto;
  storedObjectCount: number;
  reusedObjectCount: number;
  warnings: string[];
}

export interface CatalogInstallationCheckDto {
  installationId: string;
  skillId: string;
  lexicalPath: string;
  previousState: InstallationDriftState;
  driftState: InstallationDriftState;
  observedTreeDigest: string | null;
  markerStatus: InstallationMarkerStatus;
  /** Local runtime directories (.venv, venv, node_modules) skipped during content verification. */
  runtimeDirsPresent?: string[];
  reasons: string[];
  checkedAt: string;
}

export interface CatalogForgetInstallationResult {
  installationId: string;
  skillId: string;
  lexicalPath: string;
  forgottenAt: string;
}

export interface CatalogAcceptCurrentRequest {
  note?: string;
  confirm: true;
}

export interface CatalogAcceptCurrentResult {
  installation: ManagedInstallationDto;
  revision: CatalogRevisionDto;
  source: CatalogSourceDto;
  storedObjectCount: number;
  reusedObjectCount: number;
  warnings: string[];
}

export interface CatalogVerifyResult {
  checkedAt: string;
  results: CatalogInstallationCheckDto[];
}

export interface CatalogListResponse {
  health: CatalogHealthDto;
  skills: CatalogSkillSummaryDto[];
}

export interface CatalogSkillDetailDto {
  skill: CatalogSkillDto;
  revisions: CatalogRevisionDto[];
  installations: ManagedInstallationDto[];
  sources: CatalogSourceDto[];
}
