import type { SupportedOs } from "../os.js";
import type { PlatformCategory } from "../schemas/platform.js";

/** Status of one expanded root path candidate (plan §8.2). */
export type RootPathStatus =
  | "missing"
  | "exists-empty"
  | "exists-with-skills"
  | "permission-denied"
  | "external-symlink"
  | "user-disabled";

export type RootLinkType = "directory" | "symlink" | "missing" | "other";

export type PlatformDetectionStatus = "detected" | "not-detected";

/** Granular platform detection evidence level (Phase 7A / Astra §1.3). */
export type PlatformEvidenceLevel =
  | "unsupported"
  | "candidate"
  | "directory-present"
  | "installation-detected"
  | "configured"
  | "expected-visible"
  | "runtime-confirmed";

export interface PlatformDetectionEvidence {
  kind: "candidate-root" | "config-dir" | "config-file" | "binary" | "shared-root-only";
  path: string;
  exists: boolean;
}

/** Recorded when a custom platform id collides with a newly introduced built-in id. */
export interface PlatformRegistryCollisionDto {
  id: string;
  customDisplayName: string;
  builtinDisplayName: string;
  reason: "builtin-shadowed-custom";
}

/** One global root candidate of one platform, expanded for the current OS. */
export interface GlobalRootDto {
  /** SHA-256 of the normalized lexical path; identical across platforms sharing the path. */
  rootId: string;
  template: string;
  expandedPath: string;
  os: SupportedOs[];
  priority: number;
  status: RootPathStatus;
  linkType: RootLinkType;
  /** Resolved real path when the lexical path exists, otherwise null. */
  realPath: string | null;
  /** Immediate child directories containing a SKILL.md; null when unreadable/missing. */
  skillDirCount: number | null;
  /** Other platform ids that observe the same real path (dedup evidence). */
  sharedWithPlatformIds: string[];
}

export interface PlatformDto {
  id: string;
  displayName: string;
  category: PlatformCategory;
  builtin: boolean;
  enabledByDefault: boolean;
  sharedRootGroup: string | null;
  detection: PlatformDetectionStatus;
  /** Granular evidence level separating shared-root compatibility from installation evidence. */
  evidenceLevel?: PlatformEvidenceLevel;
  evidence?: PlatformDetectionEvidence[];
  aliases?: string[];
  supportsSymlinks?: boolean | "unknown";
  nativeDisableSupport?: boolean | "unknown";
  docsVerified?: boolean;
  needsRuntimeVerification?: boolean;
  globalRoots: GlobalRootDto[];
  projectRootPatterns: string[];
}

/**
 * One unique filesystem root the scanner would visit. Multiple platforms
 * reading the same real path collapse into a single entry here (plan §8.3):
 * one future SkillInstance, many PlatformObservations.
 */
export interface ScanRootDto {
  rootId: string;
  path: string;
  realPath: string | null;
  status: RootPathStatus;
  scannable: boolean;
  platformIds: string[];
  /** Display label when the root is a known shared source (e.g. "Central Skills"). */
  sourceLabel: string | null;
}

export interface PlatformsResponse {
  os: SupportedOs;
  homeDir: string;
  generatedAt: string;
  platforms: PlatformDto[];
  scanRoots: ScanRootDto[];
  collisions?: PlatformRegistryCollisionDto[];
}

export interface PlatformDetailResponse {
  os: SupportedOs;
  generatedAt: string;
  platform: PlatformDto;
}

export interface ApiErrorBody {
  error: string;
  message: string;
  details?: unknown;
}
