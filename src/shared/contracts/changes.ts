import type { HealthProblemDto } from "./problems.js";
import type { ScanStatsDto } from "./scans.js";
import type { InstanceLinkType, SkillScope } from "./skills.js";

/** Compact snapshot metadata for the bounded history browser. */
export interface ScanHistoryItemDto {
  scanId: string;
  generatedAt: string;
  isCurrent: boolean;
  stats: ScanStatsDto;
}

export interface ScanHistoryResponse {
  currentScanId: string | null;
  scans: ScanHistoryItemDto[];
}

/** A stable display projection of one instance at one point in time. */
export interface DiffInstanceRefDto {
  id: string;
  variantId: string;
  groupId: string;
  name: string;
  path: string;
  resolvedPath: string | null;
  scope: SkillScope;
  linkType: InstanceLinkType;
  platformIds: string[];
}

export type ModifiedField = "skill-md" | "files" | "identity" | "link" | "scope" | "permissions";

export interface ModifiedInstanceDto {
  before: DiffInstanceRefDto;
  after: DiffInstanceRefDto;
  fields: ModifiedField[];
}

export interface MovedInstanceDto {
  before: DiffInstanceRefDto;
  after: DiffInstanceRefDto;
  /** Exact content is high confidence; a unique same-name pair is medium. */
  confidence: "high" | "medium";
  contentModified: boolean;
}

export interface LinkChangeDto {
  instance: DiffInstanceRefDto;
  target: string | null;
}

export interface PlatformVisibilityChangeDto {
  platformId: string;
  visible: boolean;
  before: DiffInstanceRefDto | null;
  after: DiffInstanceRefDto | null;
}

export interface SnapshotDiffSummaryDto {
  total: number;
  added: number;
  removed: number;
  modified: number;
  moved: number;
  linksAdded: number;
  linksRemoved: number;
  newProblems: number;
  resolvedProblems: number;
  platformVisibilityChanges: number;
}

/** From `base` (older) to `target` (newer), regardless of id sort order. */
export interface SnapshotDiffDto {
  base: ScanHistoryItemDto;
  target: ScanHistoryItemDto;
  summary: SnapshotDiffSummaryDto;
  added: DiffInstanceRefDto[];
  removed: DiffInstanceRefDto[];
  modified: ModifiedInstanceDto[];
  moved: MovedInstanceDto[];
  linksAdded: LinkChangeDto[];
  linksRemoved: LinkChangeDto[];
  newProblems: HealthProblemDto[];
  resolvedProblems: HealthProblemDto[];
  platformVisibilityChanges: PlatformVisibilityChangeDto[];
}

export interface SnapshotDiffResponse {
  diff: SnapshotDiffDto;
}

/** Default/latest comparison. Null until at least two snapshots exist. */
export interface ChangesResponse {
  diff: SnapshotDiffDto | null;
}
