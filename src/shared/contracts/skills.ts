/**
 * Inventory data model (plan §7): a logical SkillGroup contains content
 * SkillVariants, each variant is realized by filesystem SkillInstances, and
 * every platform that can read an instance gets a PlatformObservation.
 * Nothing is ever hidden: invalid or broken entries stay in the model with
 * issues attached (plan §3.3).
 */

/** Where an instance lives (plan §7.3). */
export type SkillScope = "global" | "project" | "plugin" | "custom";

/** How the instance directory exists on disk (plan §7.3). */
export type InstanceLinkType = "directory" | "symlink" | "junction" | "file" | "unknown";

/** How a platform reaches an instance (plan §7.4). */
export type ObservationSourceKind = "native" | "shared" | "plugin" | "compatibility" | "custom";

export type IssueSeverity = "error" | "warning" | "info";

/**
 * Scan-time issue codes. The full health rule engine (H001–H015, including
 * cross-instance checks like duplicates and conflicts) arrives in Phase 4;
 * these are the problems the scanner itself observes while walking.
 */
export type SkillIssueCode =
  | "broken-symlink"
  | "missing-skill-md"
  | "invalid-frontmatter"
  | "missing-name"
  | "unreadable-path"
  | "external-symlink-target"
  | "oversized-file"
  | "symlink-cycle"
  | "scan-depth-exceeded"
  | "file-tree-truncated";

export interface SkillIssue {
  code: SkillIssueCode;
  severity: IssueSeverity;
  message: string;
}

/** Issue counts aggregated over a variant's instances (plan §7.2). */
export interface HealthSummary {
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

/** One entry of an instance's file tree, path relative to the instance dir (posix separators). */
export interface FileTreeEntry {
  path: string;
  kind: "file" | "directory" | "symlink" | "other";
  sizeBytes: number | null;
  modifiedAt: string | null;
}

/** Logical group of skills sharing a normalized name (plan §7.1). */
export interface SkillGroupDto {
  /** SHA-256 of the normalized name (plan §7.6). */
  id: string;
  normalizedName: string;
  displayName: string;
  variantIds: string[];
  instanceCount: number;
  platformIds: string[];
}

/** Same name, one specific content (plan §7.2). */
export interface SkillVariantDto {
  /** SHA-256 of groupId:skillMdHash:manifestHash (plan §7.6). */
  id: string;
  groupId: string;
  /** SHA-256 of the SKILL.md bytes; empty string when there is no readable SKILL.md. */
  skillMdHash: string;
  /** SHA-256 over the sorted file list (relative path + size). Deliberately
   * excludes mtime so identical copies collapse into one variant (plan §17
   * Phase 2 exit criteria); mtime only drives the hash cache. */
  manifestHash: string;
  name: string;
  description: string | null;
  /** All frontmatter fields preserved as a raw map (plan §9.4). */
  frontmatter: Record<string, unknown>;
  /** First bytes of the raw file for display when frontmatter is invalid. */
  rawFrontmatterPreview: string | null;
  instanceIds: string[];
  health: HealthSummary;
}

/** One real directory (or link) on disk (plan §7.3). */
export interface SkillInstanceDto {
  /** SHA-256 of the normalized lexical path (plan §7.6). */
  id: string;
  variantId: string;
  lexicalPath: string;
  /** Real path when resolvable; null for broken links / unreadable paths. */
  resolvedPath: string | null;
  skillMdPath: string | null;
  scope: SkillScope;
  linkType: InstanceLinkType;
  symlinkTarget: string | null;
  readOnly: boolean;
  projectId: string | null;
  /** The scan root this instance was discovered under. */
  sourceRootId: string;
  modifiedAt: string | null;
  sizeBytes: number | null;
  fileCount: number | null;
  /** True when the file tree hit the collection cap (plan §9.3). */
  treeTruncated: boolean;
  /** SKILL.md dirs found nested inside this skill (input for Phase 4 H009). */
  nestedSkillDirs: string[];
  issues: SkillIssue[];
}

/** One platform's view of one instance (plan §7.4). */
export interface PlatformObservationDto {
  /** SHA-256 of platformId:instanceId:rootId (plan §7.6). */
  id: string;
  platformId: string;
  instanceId: string;
  rootId: string;
  sourceKind: ObservationSourceKind;
  effectiveScope: "global" | "project";
  readOnly: boolean;
  detectedAt: string;
}
