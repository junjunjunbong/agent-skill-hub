import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import type { OperationItemPlan, OperationPlan } from "../../shared/contracts/operations.js";
import type { SupportedOs } from "../../shared/os.js";
import {
  computeTreeDigest,
  SCAN_DIGEST_EXCLUDED_DIR_NAMES,
  SCAN_DIGEST_EXCLUDED_FILE_NAMES,
} from "../identity/tree-digest.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import {
  classifyOwnership,
  detectHubManagedMarker,
  type OwnershipClassification,
} from "../policy/ownership.js";
import {
  checkOperationAllowed,
  type OperationBlocker,
  type PermissionPolicy,
} from "../policy/permissions.js";
import {
  resolveLiveBoundaries,
  verifyPathWithinBoundaries,
  type BoundarySet,
} from "../storage/boundary.js";
import {
  describeOperationBlocker,
  digestsMatch,
  isLinkType,
  permissionForOperation,
  verifyPlanIntegrity,
} from "./planner.js";

export type PreflightFailureCode =
  | "plan-tampered"
  | "plan-expired"
  | "dry-run-only"
  | "plan-has-blockers"
  | "digest-mismatch"
  | "policy-changed"
  | "outside-boundary"
  | "target-missing"
  | "type-mismatch"
  | "symlink-target-changed"
  | "content-changed"
  | "ownership-changed"
  | "permission-denied"
  | "destination-exists"
  | "backup-missing"
  | "parent-not-writable"
  | "invalid-destination";

export interface PreflightFailure {
  code: PreflightFailureCode;
  message: string;
  /** Null when the plan as a whole was refused. */
  itemId: string | null;
  path: string | null;
}

export interface PreflightResult {
  /** True iff `failures` is empty. */
  ok: boolean;
  failures: PreflightFailure[];
  warnings: string[];
  checkedAt: string;
}

export interface PreflightInput {
  plan: OperationPlan;
  /** The digest the user confirmed; always pass it when applying a plan. */
  expectedPlanDigest?: string;
  /** Everything below comes from the live stores, never from the plan's snapshot. */
  policy: PermissionPolicy;
  homeDir: string;
  projectPaths: readonly string[];
  approvedRootPaths: readonly string[];
  /** Stored records enabling repointing detection (CR1 finding 7) and scoped ownership (finding 10). */
  projects?: readonly { id: string; path: string }[];
  approvedRoots?: readonly { path: string; realPath: string }[];
  archiveDir: string;
  now?: Date;
}

/** Ends the checks of one item; the first broken assumption voids the rest. */
class Refusal extends Error {
  constructor(
    readonly code: PreflightFailureCode,
    message: string,
    readonly path: string,
  ) {
    super(message);
  }
}

interface LiveContext {
  os: SupportedOs;
  policy: PermissionPolicy;
  homeRealPath: string;
  boundaries: BoundarySet;
  projects: readonly { id: string; path: string }[];
  approvedRoots: readonly { path: string; realPath: string }[];
  archiveDir: string;
  warnings: string[];
}

/**
 * Re-validates a confirmed plan against the live filesystem right before it is
 * applied (Astra §4.2). Read-only. Any difference from what was planned is a
 * failure and calls for a new plan, never for adjusting this one.
 *
 * Plan-level problems are reported alone: the paths of an untrusted or stale
 * plan are not even looked at. A passing result ages immediately, so callers
 * run this under the operation lock and apply right after.
 */
export async function preflightPlan(input: PreflightInput): Promise<PreflightResult> {
  const { plan, policy } = input;
  const now = input.now ?? new Date();
  const warnings: string[] = [];
  const failures = checkPlan(input, now);

  if (failures.length === 0) {
    const context: LiveContext = {
      os: plan.os,
      policy,
      homeRealPath: await fs.realpath(input.homeDir).catch(() => input.homeDir),
      boundaries: await resolveLiveBoundaries({ ...input, os: plan.os }),
      projects: input.projects ?? [],
      approvedRoots: input.approvedRoots ?? [],
      archiveDir: input.archiveDir,
      warnings,
    };
    for (const item of plan.items) {
      try {
        await (item.kind === "restore"
          ? checkRestoreItem(item, context)
          : checkExistingItem(item, context));
      } catch (error) {
        if (!(error instanceof Refusal)) {
          throw error;
        }
        const { code, message, path } = error;
        failures.push({ code, message, itemId: item.itemId, path });
      }
    }
  }
  return { ok: failures.length === 0, failures, warnings, checkedAt: now.toISOString() };
}

function checkPlan(input: PreflightInput, now: Date): PreflightFailure[] {
  const { plan, expectedPlanDigest, policy } = input;
  const failures: PreflightFailure[] = [];
  const refuse = (code: PreflightFailureCode, message: string): void => {
    failures.push({ code, message, itemId: null, path: null });
  };

  if (!verifyPlanIntegrity(plan)) {
    // Nothing else in it can be believed, including its expiry.
    refuse("plan-tampered", "the plan does not match its own digest");
    return failures;
  }
  if (expectedPlanDigest !== undefined && !digestsMatch(expectedPlanDigest, plan.planDigest)) {
    refuse("digest-mismatch", "the confirmation belongs to a different plan");
  }
  // Negated so that an unparseable expiry counts as expired.
  if (!(now.getTime() <= Date.parse(plan.expiresAt))) {
    refuse("plan-expired", `the plan expired at ${plan.expiresAt}`);
  }
  if (plan.dryRunOnly) {
    refuse("dry-run-only", "the plan was made for export and cannot be applied");
  }
  if (plan.blockers.length > 0) {
    refuse("plan-has-blockers", `the plan is blocked: ${plan.blockers.join("; ")}`);
  } else if (plan.items.length === 0) {
    refuse("plan-has-blockers", "the plan contains no items");
  }
  if (policy.policyVersion !== plan.policyVersion) {
    refuse(
      "policy-changed",
      `permissions changed since planning (version ${plan.policyVersion} is now ${policy.policyVersion})`,
    );
  }
  return failures;
}

/** unlink-symlink, remove-broken-symlink and archive: the target must be as planned. */
async function checkExistingItem(item: OperationItemPlan, context: LiveContext): Promise<void> {
  const { target, kind } = item;
  const { lexicalPath, linkType } = target;
  const parent = await locateParent(lexicalPath, "target-missing", context);

  const stats = await lstatOrNull(lexicalPath);
  if (stats === null) {
    throw new Refusal("target-missing", "the target no longer exists", lexicalPath);
  }
  assertEntryType(stats, item, lexicalPath);

  let resolvedPath: string | null;
  let fsWritable: boolean | null = null;
  let hasHubManagedMarker = false;
  if (isLinkType(linkType)) {
    await assertLinkText(lexicalPath, target.symlinkTarget);
    resolvedPath = await resolveLink(lexicalPath);
    if (kind === "remove-broken-symlink" && resolvedPath !== null) {
      throw new Refusal(
        "symlink-target-changed",
        `the link is no longer broken; it leads to ${resolvedPath}`,
        lexicalPath,
      );
    }
    assertSameResolution(resolvedPath, item, context);
    if (resolvedPath !== null) {
      if (!isInsideAny(context.boundaries.real, resolvedPath, context.os)) {
        throw new Refusal(
          "outside-boundary",
          `the link leads outside every approved boundary: ${resolvedPath}`,
          lexicalPath,
        );
      }
      fsWritable = (await probeDirectory(resolvedPath, context.os)).writable;
    }
  } else {
    const live = await verifyPathWithinBoundaries(lexicalPath, context.boundaries, context.os);
    if (!live.allowed) {
      throw new Refusal(
        "outside-boundary",
        `the target is not inside an approved boundary (${live.reason})`,
        lexicalPath,
      );
    }
    resolvedPath = live.realPath;
    assertSameResolution(resolvedPath, item, context);
    fsWritable = (await probeDirectory(resolvedPath, context.os)).writable;
    hasHubManagedMarker = await detectHubManagedMarker(resolvedPath);
  }

  const scoped = ownershipScopeFor(lexicalPath, context);
  const classification = classifyOwnership({
    lexicalPath,
    resolvedPath,
    scope: scoped.scope,
    ...(scoped.approvedRootPath === undefined ? {} : { approvedRootPath: scoped.approvedRootPath }),
    linkType,
    sourceKinds: [],
    issues: [],
    os: context.os,
    fsWritable,
    hasHubManagedMarker,
  });
  assertAuthorized(item, classification, parent, stats, context);
  if (!isLinkType(linkType)) {
    if (classification.ownership !== target.ownership) {
      throw new Refusal(
        "ownership-changed",
        `ownership changed from ${target.ownership} to ${classification.ownership}`,
        lexicalPath,
      );
    }
    await assertContent(item, lexicalPath, context.boundaries.real, context);
  }

  // Archiving moves the entry to destinationPath; removing a link saves a copy
  // at backupPath. Either way nothing may be there yet.
  const archivePath = kind === "archive" ? item.destinationPath : item.backupPath;
  if (archivePath === null) {
    throw new Refusal("invalid-destination", "the plan names no archive path", lexicalPath);
  }
  await assertInsideArchive(archivePath, context);
  await assertVacant(archivePath);
}

/** restore: the backup must be as recorded and its original place still free. */
async function checkRestoreItem(item: OperationItemPlan, context: LiveContext): Promise<void> {
  const { target, backupPath, destinationPath } = item;
  if (backupPath === null) {
    throw new Refusal("backup-missing", "the plan names no backup", target.lexicalPath);
  }
  if (destinationPath === null) {
    throw new Refusal("invalid-destination", "the plan names no destination", target.lexicalPath);
  }

  await assertInsideArchive(backupPath, context);
  const stats = await lstatOrNull(backupPath);
  if (stats === null) {
    throw new Refusal("backup-missing", "the backup no longer exists", backupPath);
  }
  assertEntryType(stats, item, backupPath);
  if (isLinkType(target.linkType)) {
    await assertLinkText(backupPath, target.symlinkTarget);
  } else {
    await assertContent(item, backupPath, [await fs.realpath(context.archiveDir)], context);
  }

  const parent = await locateParent(destinationPath, "invalid-destination", context);
  await assertVacant(destinationPath);
  const scoped = ownershipScopeFor(destinationPath, context);
  const classification = classifyOwnership({
    lexicalPath: destinationPath,
    resolvedPath: parent.entryRealPath,
    scope: scoped.scope,
    ...(scoped.approvedRootPath === undefined ? {} : { approvedRootPath: scoped.approvedRootPath }),
    linkType: target.linkType,
    sourceKinds: [],
    issues: [],
    os: context.os,
    fsWritable: null,
  });
  assertAuthorized(item, classification, parent, null, context);
}

interface ParentLocation {
  /** Real path of the parent joined with the entry name; never follows the entry. */
  entryRealPath: string;
  probe: DirectoryProbe;
}

async function locateParent(
  entryPath: string,
  missingCode: PreflightFailureCode,
  context: LiveContext,
): Promise<ParentLocation> {
  const p = pathModuleFor(context.os);
  const parent = await verifyPathWithinBoundaries(
    p.dirname(entryPath),
    context.boundaries,
    context.os,
  );
  if (!parent.allowed) {
    throw parent.reason === "not-found"
      ? new Refusal(missingCode, "the containing directory no longer exists", entryPath)
      : new Refusal(
          "outside-boundary",
          "the containing directory is not inside an approved boundary",
          entryPath,
        );
  }
  return {
    entryRealPath: p.join(parent.realPath, p.basename(entryPath)),
    probe: await probeDirectory(parent.realPath, context.os),
  };
}

const CODE_FOR_BLOCKER: Record<OperationBlocker, PreflightFailureCode> = {
  "permission-not-granted": "permission-denied",
  "protected-source": "ownership-changed",
  "read-only-source": "ownership-changed",
  "write-authority-unverified": "ownership-changed",
  "parent-directory-read-only": "parent-not-writable",
  "parent-directory-unverified": "parent-not-writable",
  "content-not-readable": "permission-denied",
  "not-a-link": "type-mismatch",
  "not-hub-managed": "ownership-changed",
};

function assertAuthorized(
  item: OperationItemPlan,
  classification: OwnershipClassification,
  parent: ParentLocation,
  /** The entry about to be moved or removed; null when one will be created. */
  entry: Stats | null,
  context: LiveContext,
): void {
  const { blockers } = checkOperationAllowed({
    policy: context.policy,
    permission: permissionForOperation(item.kind),
    targetRealPath: parent.entryRealPath,
    os: context.os,
    homeRealPath: context.homeRealPath,
    classification,
    linkType: item.target.linkType,
    parentDirWritable:
      entry === null ? parent.probe.writable : allowsEntryRemoval(parent.probe, entry.uid),
  });
  const [first] = blockers;
  if (first !== undefined) {
    throw new Refusal(
      CODE_FOR_BLOCKER[first],
      blockers.map((blocker) => describeOperationBlocker(blocker, item.kind)).join("; "),
      item.target.lexicalPath,
    );
  }
}

/** Node reports Windows junctions as symbolic links, so both count as links. */
function assertEntryType(stats: Stats, item: OperationItemPlan, entryPath: string): void {
  const { linkType } = item.target;
  const matches = isLinkType(linkType)
    ? stats.isSymbolicLink()
    : linkType === "directory" && stats.isDirectory();
  if (!matches) {
    throw new Refusal("type-mismatch", `the entry is no longer a ${linkType}`, entryPath);
  }
}

async function assertLinkText(linkPath: string, expected: string | null): Promise<void> {
  const live = await fs.readlink(linkPath).catch(() => null);
  if (live === null || live !== expected) {
    throw new Refusal(
      "symlink-target-changed",
      `the link points to ${live ?? "an unreadable target"} instead of ${expected ?? "a recorded target"}`,
      linkPath,
    );
  }
}

/** Null when the link is broken. */
async function resolveLink(linkPath: string): Promise<string | null> {
  try {
    return await fs.realpath(linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return null;
    }
    // E.g. EACCES: the target may well exist, so the link is not proven broken.
    throw new Refusal(
      "permission-denied",
      `the link target could not be checked (${code ?? "unknown error"})`,
      linkPath,
    );
  }
}

/** Catches a link swapped further along the path, which `readlink` cannot show. */
function assertSameResolution(
  live: string | null,
  item: OperationItemPlan,
  context: LiveContext,
): void {
  const { resolvedPath: planned, lexicalPath } = item.target;
  const key = (value: string | null): string | null =>
    value === null ? null : normalizePathForId(value, context.os);
  if (item.kind !== "remove-broken-symlink" && key(live) !== key(planned)) {
    throw new Refusal(
      "symlink-target-changed",
      `the path now leads to ${live ?? "nothing"} instead of ${planned ?? "nothing"}`,
      lexicalPath,
    );
  }
}

async function assertContent(
  item: OperationItemPlan,
  dirPath: string,
  boundaryRealDirs: readonly string[],
  context: LiveContext,
): Promise<void> {
  const { treeDigest } = item.target;
  if (treeDigest === null) {
    context.warnings.push(`${dirPath}: content could not be verified; no digest was recorded`);
    return;
  }
  const live = await computeTreeDigest(dirPath, {
    os: context.os,
    boundaryRealDirs,
    excludedDirNames: SCAN_DIGEST_EXCLUDED_DIR_NAMES,
    excludedFileNames: SCAN_DIGEST_EXCLUDED_FILE_NAMES,
  });
  if (!live.complete) {
    throw new Refusal(
      "content-changed",
      `the content can no longer be verified: ${live.incompleteReasons.join(", ")}`,
      dirPath,
    );
  }
  if (live.digest !== treeDigest) {
    throw new Refusal("content-changed", "the content changed since it was recorded", dirPath);
  }
}

/**
 * Requires a path strictly inside the archive, both as written and once the
 * directories that already exist on the way are resolved. The entry itself is
 * not followed, since a backup may be a link.
 */
async function assertInsideArchive(entryPath: string, context: LiveContext): Promise<void> {
  const { archiveDir, os } = context;
  const p = pathModuleFor(os);
  const parentPath = p.dirname(entryPath);
  const refusal = new Refusal(
    "invalid-destination",
    "the path is not inside the archive directory",
    entryPath,
  );
  if (
    !p.isAbsolute(entryPath) ||
    p.normalize(entryPath) !== entryPath ||
    !isPathInside(archiveDir, parentPath, os)
  ) {
    throw refusal;
  }
  const [realArchive, realParent] = [
    await resolveExistingPart(archiveDir, os),
    await resolveExistingPart(parentPath, os),
  ];
  if (realArchive === null || realParent === null || !isPathInside(realArchive, realParent, os)) {
    throw refusal;
  }
}

/**
 * The real path a possibly missing directory has or would get. Null when an
 * existing part of it cannot be resolved, such as a dangling link.
 */
async function resolveExistingPart(dirPath: string, os: SupportedOs): Promise<string | null> {
  const p = pathModuleFor(os);
  try {
    return await fs.realpath(dirPath);
  } catch (error) {
    const parentPath = p.dirname(dirPath);
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      parentPath === dirPath ||
      (await lstatOrNull(dirPath)) !== null
    ) {
      return null;
    }
    const parent = await resolveExistingPart(parentPath, os);
    return parent === null ? null : p.join(parent, p.basename(dirPath));
  }
}

async function assertVacant(entryPath: string): Promise<void> {
  if ((await lstatOrNull(entryPath)) !== null) {
    throw new Refusal("destination-exists", "something already exists at this path", entryPath);
  }
}

/** Null only when the entry verifiably does not exist. */
async function lstatOrNull(entryPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(entryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw new Refusal(
      "permission-denied",
      `the path could not be inspected (${code ?? "unknown error"})`,
      entryPath,
    );
  }
}

function ownershipScopeFor(
  lexicalPath: string,
  context: LiveContext,
): { scope: "global" | "project" | "custom"; approvedRootPath?: string } {
  const project = context.projects.find((entry) => isPathInside(entry.path, lexicalPath, context.os));
  if (project !== undefined) {
    return { scope: "project", approvedRootPath: project.path };
  }
  const approved = context.approvedRoots.find((entry) =>
    isPathInside(entry.path, lexicalPath, context.os),
  );
  if (approved !== undefined) {
    return { scope: "custom", approvedRootPath: approved.path };
  }
  return { scope: "global" };
}

function isInsideAny(boundaries: readonly string[], target: string, os: SupportedOs): boolean {
  return boundaries.some((boundary) => isPathInside(boundary, target, os));
}

interface DirectoryProbe {
  /** Null when it could not be determined. */
  writable: boolean | null;
  sticky: boolean;
  uid: number;
}

/** Node exposes no S_ISVTX constant. */
const STICKY_BIT = 0o1000;

/**
 * The scanner's writability rules (`scanner/walk.ts`), applied live. On Windows
 * only the read-only attribute is visible, so an ACL can still refuse later.
 */
async function probeDirectory(dirRealPath: string, os: SupportedOs): Promise<DirectoryProbe> {
  const stats = await lstatOrNull(dirRealPath);
  if (stats === null || !stats.isDirectory()) {
    return { writable: null, sticky: false, uid: -1 };
  }
  const probe = { sticky: (stats.mode & STICKY_BIT) !== 0, uid: stats.uid };
  if (os === "win32") {
    return { ...probe, writable: (stats.mode & 0o222) !== 0 };
  }
  try {
    await fs.access(dirRealPath, fsConstants.W_OK | fsConstants.X_OK);
    return { ...probe, writable: true };
  } catch {
    return { ...probe, writable: false };
  }
}

/** In a sticky directory such as /tmp only an owner may remove an entry. */
function allowsEntryRemoval(parent: DirectoryProbe, entryUid: number): boolean | null {
  const uid = process.getuid?.();
  if (parent.writable !== true || !parent.sticky || uid === undefined || uid === 0) {
    return parent.writable;
  }
  return parent.uid === uid || entryUid === uid;
}
