import type { SupportedOs } from "../os.js";
import type { RootPathStatus } from "./platforms.js";
import type {
  FileTreeEntry,
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillIssue,
  SkillVariantDto,
} from "./skills.js";

/** A user-approved project root (plan §13.3). */
export interface ProjectDto {
  /** SHA-256 of the normalized real (or lexical) project path. */
  id: string;
  /** Absolute path as stored. */
  path: string;
  realPath: string | null;
  /** Basename of the path, for display. */
  name: string;
  addedAt: string;
  /** Whether the directory existed when this payload was generated. */
  exists: boolean;
}

/**
 * One unique filesystem root visited (or skipped) by a scan. Global roots
 * come from the platform registry's merged scan plan; project roots come
 * from expanding each platform's projectRootPatterns against approved
 * project directories. Roots sharing a real path are merged (plan §8.3).
 */
export interface SnapshotRootDto {
  rootId: string;
  path: string;
  realPath: string | null;
  /** "custom" = a user-approved extra root (Phase 6 §3.3). */
  scope: "global" | "project" | "custom";
  projectId: string | null;
  platformIds: string[];
  status: RootPathStatus;
  /** True when the walker actually descended into this root. */
  scanned: boolean;
  instanceCount: number;
  /** Display label for known shared sources (e.g. "Central Skills"). */
  sourceLabel: string | null;
  /** Root-level problems (e.g. scan depth exceeded somewhere below). */
  issues: SkillIssue[];
}

export interface ScanStatsDto {
  startedAt: string;
  durationMs: number;
  rootsResolved: number;
  rootsScanned: number;
  groupCount: number;
  variantCount: number;
  instanceCount: number;
  observationCount: number;
  issueCount: number;
  hashCacheHits: number;
  hashCacheMisses: number;
}

/**
 * The versioned scan snapshot persisted as JSON (plan §15): one current
 * snapshot plus a bounded history. This is the single source every
 * inventory API reads from.
 */
export interface ScanSnapshot {
  schemaVersion: 1;
  scanId: string;
  generatedAt: string;
  os: SupportedOs;
  homeDir: string;
  projects: ProjectDto[];
  roots: SnapshotRootDto[];
  groups: SkillGroupDto[];
  variants: SkillVariantDto[];
  instances: SkillInstanceDto[];
  observations: PlatformObservationDto[];
  /** File tree per instance id, capped per plan §9.3. */
  trees: Record<string, FileTreeEntry[]>;
  stats: ScanStatsDto;
}

/** Snapshot metadata without the inventory arrays (list/summary payloads). */
export interface ScanSummaryDto {
  scanId: string;
  generatedAt: string;
  os: SupportedOs;
  homeDir: string;
  projects: ProjectDto[];
  roots: SnapshotRootDto[];
  stats: ScanStatsDto;
}

// --- API response shapes (plan §13.1, §13.2, §13.3) ---

export interface ScanResponse {
  summary: ScanSummaryDto;
}

export interface SkillGroupsResponse {
  /** Null when no scan has run yet. */
  scanId: string | null;
  generatedAt: string | null;
  groups: SkillGroupDto[];
}

export interface SkillVariantsResponse {
  scanId: string | null;
  generatedAt: string | null;
  variants: SkillVariantDto[];
}

export interface SkillVariantDetailResponse {
  scanId: string;
  variant: SkillVariantDto;
  group: SkillGroupDto | null;
  instances: SkillInstanceDto[];
}

export interface InstancesResponse {
  scanId: string | null;
  generatedAt: string | null;
  instances: SkillInstanceDto[];
  /** All observations of the snapshot, so list views can join platform
   * visibility client-side without one request per instance. */
  observations: PlatformObservationDto[];
}

export interface InstanceDetailResponse {
  scanId: string;
  instance: SkillInstanceDto;
  variant: SkillVariantDto | null;
  group: SkillGroupDto | null;
  observations: PlatformObservationDto[];
}

export interface InstanceSkillMdResponse {
  instanceId: string;
  path: string;
  sizeBytes: number;
  /** True when the content was cut at the read limit (plan §9.3). */
  truncated: boolean;
  content: string;
}

export interface InstanceTreeResponse {
  instanceId: string;
  entries: FileTreeEntry[];
  truncated: boolean;
}

export interface ProjectsResponse {
  projects: ProjectDto[];
}

export interface ProjectResponse {
  project: ProjectDto;
}
