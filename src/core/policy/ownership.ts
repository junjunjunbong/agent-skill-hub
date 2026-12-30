import fs from "node:fs/promises";
import path from "node:path";
import type {
  InstanceLinkType,
  ObservationSourceKind,
  SkillIssue,
  SkillOwnershipKind,
  SkillScope,
  WriteAuthority,
} from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import type { BoundarySet } from "../storage/boundary.js";

/** Marker file the Hub writes into directories it deployed itself. */
export const HUB_MANAGED_MARKER = ".hub-managed.json";

/** Stable reason codes surfaced through `readOnlyReasons`. */
export const OWNERSHIP_REASON = {
  pluginManaged: "plugin-managed-source",
  systemBuiltin: "system-builtin-path",
  vendorManaged: "vendor-managed-source",
  outsideBoundary: "outside-approved-boundary",
  unreadable: "unreadable-path",
  filesystemReadOnly: "filesystem-readonly",
  /** Not proof of being read-only: writability simply was never established. */
  writabilityUnverified: "writability-unverified",
  /**
   * A hub marker without a catalog record behind it. A diagnostic only: such a
   * directory is judged like any other local one and does not become read-only.
   */
  fakeOrUntrackedHubMarker: "fake-or-untracked-hub-marker",
  /** A hub marker that the catalog could not be asked about; a diagnostic as well. */
  hubMarkerUnverified: "hub-marker-unverified",
} as const;

export interface OwnershipInput {
  lexicalPath: string;
  resolvedPath: string | null;
  scope: SkillScope;
  linkType: InstanceLinkType;
  sourceKinds: readonly ObservationSourceKind[];
  issues: readonly SkillIssue[];
  os: SupportedOs;
  /** Optional live filesystem writability signal captured by walker (null if unknown). */
  fsWritable?: boolean | null;
  /**
   * Optional explicit marker detected inside the directory (e.g. .hub-managed.json).
   * Only a claim; `hubManagedVerified` decides whenever it is supplied.
   */
  hasHubManagedMarker?: boolean;
  /**
   * Whether the catalog DB (`managed_installations`), the sole authority for
   * `hub-managed`, has a record of this installation. Callers with access to
   * the DB MUST pass a boolean: `true` means hub-managed even when the marker
   * file is gone, `false` means a marker on disk is fake or untracked. `null`
   * means that the DB could not answer, for example because it is suspended: a
   * marker is then neither believed nor called fake.
   *
   * Leaving it undefined keeps the Phase 7 behavior of trusting
   * `hasHubManagedMarker`, for callers that have no catalog to ask.
   */
  hubManagedVerified?: boolean | null;
  /**
   * Optional explicit known vendor/plugin/system path prefixes. Absolute hints
   * match as prefixes; `$HOME`-rooted or relative ones match anywhere as a
   * consecutive run of path segments.
   */
  vendorPathHints?: readonly string[];
  /**
   * The project or approved root a `project`/`custom` entry was found under.
   * Its own location is the user's choice, so plugin and system names only
   * count below it: `~/dev/plugins/my-app` and `/opt/work/app` are ordinary
   * projects. A path outside of it is still judged as a whole.
   */
  approvedRootPath?: string | null;
  /** Where `approvedRootPath` really leads, for matching the resolved path. */
  approvedRootRealPath?: string | null;
}

export interface OwnershipClassification {
  ownership: SkillOwnershipKind;
  writeAuthority: WriteAuthority;
  readOnly: boolean;
  reasons: string[];
}

/** Spreads into {@link OwnershipInput}. */
export interface ApprovedRootMatch {
  scope: "global" | "project" | "custom";
  approvedRootPath: string | null;
  approvedRootRealPath: string | null;
}

/**
 * The project or approved root an entry belongs to, shared by everything that
 * classifies ownership so that planning and preflight cannot disagree. Roots
 * may be nested, and then the deepest one counts, as it does for the scan.
 *
 * With live `boundaries`, a root missing from them (gone, or leading somewhere
 * else than the directory the user approved) vouches for nothing: neither its
 * path nor its real path is passed on. Without them the real path is unknown.
 */
export function findDeepestApprovedRoot(
  targetPath: string,
  opts: {
    projects: readonly { path: string }[];
    approvedRoots: readonly { path: string }[];
    boundaries?: BoundarySet | undefined;
    os: SupportedOs;
  },
): ApprovedRootMatch {
  const { boundaries, os } = opts;
  const liveKeys = boundaries?.lexical.map((entry) => normalizePathForId(entry, os));
  let deepest: ApprovedRootMatch = {
    scope: "global",
    approvedRootPath: null,
    approvedRootRealPath: null,
  };
  let deepestLevel = -1;
  for (const { scope, path: rootPath } of [
    ...opts.projects.map((entry) => ({ scope: "project" as const, path: entry.path })),
    ...opts.approvedRoots.map((entry) => ({ scope: "custom" as const, path: entry.path })),
  ]) {
    const key = normalizePathForId(rootPath, os);
    const level = segmentsOf(key).length;
    const realPath = boundaries?.real[liveKeys?.indexOf(key) ?? -1] ?? null;
    const isLive = boundaries === undefined || realPath !== null;
    if (isLive && level > deepestLevel && isPathInside(rootPath, targetPath, os)) {
      deepest = { scope, approvedRootPath: rootPath, approvedRootRealPath: realPath };
      deepestLevel = level;
    }
  }
  return deepest;
}

/** Ancestor directory names that mark plugin or marketplace caches. */
const PLUGIN_SEGMENTS: ReadonlySet<string> = new Set([
  "plugins",
  "plugin-cache",
  "marketplace",
  "marketplaces",
  "skills-marketplace",
]);

const POSIX_SYSTEM_PREFIXES: readonly (readonly string[])[] = [
  ["usr"],
  ["opt"],
  ["bin"],
  ["sbin"],
  ["lib"],
  ["lib64"],
  ["etc"],
  ["snap"],
  ["nix", "store"],
  // macOS; a user's own ~/Library starts with /Users and never matches.
  ["system"],
  ["library"],
];

const WINDOWS_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "program files",
  "program files (x86)",
  "programdata",
  "windows",
]);

/**
 * Vendor-owned layouts recognized without a hint. `skills/.system` is where
 * Codex keeps its bundled skills; matching without the `.codex` parent also
 * covers a Codex skills root that is a symlink onto a shared directory.
 */
const VENDOR_SEQUENCES: readonly (readonly string[])[] = [
  ["skills", ".system"],
  ["vendor-managed"],
];

/** A hint ending in one of these names a system/builtin root, not a vendor one. */
const BUILTIN_HINT_NAMES: ReadonlySet<string> = new Set(["builtin", "builtins", "system"]);

const HOME_TOKENS: ReadonlySet<string> = new Set(["~", "$home", "${home}"]);

const PROTECTED_OWNERSHIP: ReadonlySet<SkillOwnershipKind> = new Set<SkillOwnershipKind>([
  "plugin-managed",
  "vendor-managed",
  "system-builtin",
]);

/** Sources the Hub only ever observes, whatever the OS mode bits say. */
export function isProtectedOwnership(ownership: SkillOwnershipKind): boolean {
  return PROTECTED_OWNERSHIP.has(ownership);
}

/**
 * Lower-cased path segments. Case is folded and both separators are accepted
 * on every OS: matching too much only over-protects, matching too little
 * would expose a managed source to mutation.
 */
function segmentsOf(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "?");
}

function startsWithSegments(segments: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length > 0 && prefix.every((segment, index) => segments[index] === segment);
}

function containsSegments(segments: readonly string[], run: readonly string[]): boolean {
  return segments.some((_, start) => startsWithSegments(segments.slice(start), run));
}

interface JudgedPath {
  segments: readonly string[];
  /** Leading segments the user vouched for by approving them; 0 for none. */
  approvedDepth: number;
}

function judgedPath(value: string, input: OwnershipInput): JudgedPath {
  const { os, scope } = input;
  const approved =
    scope === "project" || scope === "custom"
      ? [input.approvedRootPath, input.approvedRootRealPath]
      : [];
  const depths = approved
    .filter((base): base is string => typeof base === "string" && base.length > 0)
    .filter((base) => isPathInside(base, value, os))
    .map((base) => segmentsOf(normalizePathForId(base, os)).length);
  return {
    segments: segmentsOf(normalizePathForId(value, os)),
    approvedDepth: Math.max(0, ...depths),
  };
}

function isPluginPath({ segments, approvedDepth }: JudgedPath): boolean {
  // Ancestors only: a user's own skill may legitimately be named "marketplace".
  return segments.slice(approvedDepth, -1).some((segment) => PLUGIN_SEGMENTS.has(segment));
}

/**
 * System locations are anchored at the filesystem root, so an approved root
 * inside one covers it, while `lib` or `opt` further down is just a name.
 */
function isSystemPath({ segments, approvedDepth }: JudgedPath, os: SupportedOs): boolean {
  if (os === "win32") {
    const [drive, top] = segments;
    return approvedDepth < 2 && /^[a-z]:$/.test(drive ?? "") && WINDOWS_SYSTEM_DIRS.has(top ?? "");
  }
  return POSIX_SYSTEM_PREFIXES.some(
    (prefix) => approvedDepth < prefix.length && startsWithSegments(segments, prefix),
  );
}

function matchHint(
  paths: readonly (readonly string[])[],
  hint: string,
  os: SupportedOs,
): "builtin" | "vendor" | null {
  const absolute = pathModuleFor(os).isAbsolute(hint);
  const hintSegments = segmentsOf(hint).filter((segment) => !HOME_TOKENS.has(segment));
  const matches = paths.some((segments) =>
    absolute
      ? startsWithSegments(segments, hintSegments)
      : containsSegments(segments, hintSegments),
  );
  if (!matches) {
    return null;
  }
  return BUILTIN_HINT_NAMES.has(hintSegments.at(-1) ?? "") ? "builtin" : "vendor";
}

function protectedSourceOf(
  input: OwnershipInput,
): { ownership: SkillOwnershipKind; reason: string } | null {
  // Either end of a link is enough: a link into a plugin cache and a plugin
  // directory linking out are both managed by someone else.
  const judged = [input.lexicalPath, input.resolvedPath]
    .filter((value): value is string => value !== null)
    .map((value) => judgedPath(value, input));
  const paths = judged.map(({ segments }) => segments);

  if (
    input.scope === "plugin" ||
    input.sourceKinds.includes("plugin") ||
    judged.some((entry) => isPluginPath(entry))
  ) {
    return { ownership: "plugin-managed", reason: OWNERSHIP_REASON.pluginManaged };
  }

  const hints = (input.vendorPathHints ?? []).map((hint) => matchHint(paths, hint, input.os));
  if (judged.some((entry) => isSystemPath(entry, input.os)) || hints.includes("builtin")) {
    return { ownership: "system-builtin", reason: OWNERSHIP_REASON.systemBuiltin };
  }
  if (
    hints.includes("vendor") ||
    paths.some((segments) => VENDOR_SEQUENCES.some((run) => containsSegments(segments, run)))
  ) {
    return { ownership: "vendor-managed", reason: OWNERSHIP_REASON.vendorManaged };
  }
  return null;
}

/**
 * Classifies who manages one skill installation and whether the Hub could
 * ever be allowed to change it (Phase 7A). Pure and conservative: `writable`
 * requires positive evidence, everything else degrades.
 *
 * `readOnly` drives H015 and the UI, so it is only set on concrete evidence.
 * When writability was never probed (`fsWritable` null/undefined, or there is
 * no resolved target to have probed) the result is `readOnly: false` with
 * `writeAuthority: "read-only"` and reason `writability-unverified`: no noisy
 * health finding, but no mutation authority either. Likewise a hub marker the
 * catalog does not back is reported without affecting `readOnly`.
 */
export function classifyOwnership(input: OwnershipInput): OwnershipClassification {
  const source = protectedSourceOf(input);
  const codes = new Set(input.issues.map((issue) => issue.code));
  const outside = codes.has("external-symlink-target") || codes.has("path-escape");
  const unreadable = codes.has("unreadable-path");
  const fsReadOnly = input.fsWritable === false;
  const fsWritable = input.fsWritable === true && input.resolvedPath !== null;

  const reasons: string[] = [];
  if (source !== null) {
    reasons.push(source.reason);
  }
  if (outside) {
    reasons.push(OWNERSHIP_REASON.outsideBoundary);
  }
  if (unreadable) {
    reasons.push(OWNERSHIP_REASON.unreadable);
  }
  if (fsReadOnly) {
    reasons.push(OWNERSHIP_REASON.filesystemReadOnly);
  }
  const readOnly = reasons.length > 0;
  if (!readOnly && !fsWritable) {
    reasons.push(OWNERSHIP_REASON.writabilityUnverified);
  }
  // Pushed after `readOnly` is settled, because it must not raise H015.
  const isUnverifiedMarker =
    input.hasHubManagedMarker === true && input.hubManagedVerified === null;
  if (source === null && input.hasHubManagedMarker === true && input.hubManagedVerified === false) {
    reasons.push(OWNERSHIP_REASON.fakeOrUntrackedHubMarker);
  } else if (source === null && isUnverifiedMarker) {
    reasons.push(OWNERSHIP_REASON.hubMarkerUnverified);
  }

  let ownership: SkillOwnershipKind;
  if (source !== null) {
    ownership = source.ownership;
  } else if (outside || unreadable || isUnverifiedMarker) {
    // Content that may not or cannot be read proves nothing about its owner, and
    // neither does a marker without anyone to back it.
    ownership = "unknown";
  } else if (input.hubManagedVerified ?? input.hasHubManagedMarker === true) {
    ownership = "hub-managed";
  } else {
    ownership = fsWritable || fsReadOnly ? "local-unmanaged" : "unknown";
  }

  let writeAuthority: WriteAuthority;
  if (source !== null || outside) {
    writeAuthority = "protected";
  } else {
    writeAuthority = !readOnly && fsWritable ? "writable" : "read-only";
  }

  return { ownership, writeAuthority, readOnly, reasons };
}

/**
 * Ownership as seen through one observation route. A plugin route is always
 * protected, even onto an otherwise writable instance; every other route
 * inherits the instance's own classification.
 */
export function classifyObservationOwnership(
  observationSourceKind: ObservationSourceKind,
  instanceClassification: OwnershipClassification,
): OwnershipClassification {
  if (observationSourceKind !== "plugin") {
    return { ...instanceClassification, reasons: [...instanceClassification.reasons] };
  }
  return {
    ownership: "plugin-managed",
    writeAuthority: "protected",
    readOnly: true,
    reasons: [...new Set([OWNERSHIP_REASON.pluginManaged, ...instanceClassification.reasons])],
  };
}

/**
 * True when the directory carries the Hub's marker as a regular file. Uses
 * lstat, so a symlinked marker never counts. The marker is a claim and not
 * proof, since a downloaded skill can ship one: it labels ownership but never
 * raises write authority. Callers with a catalog must back it with
 * `hubManagedVerified`.
 */
export async function detectHubManagedMarker(dirPath: string): Promise<boolean> {
  try {
    return (await fs.lstat(path.join(dirPath, HUB_MANAGED_MARKER))).isFile();
  } catch {
    return false;
  }
}
