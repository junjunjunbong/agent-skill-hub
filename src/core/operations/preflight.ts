import { constants as fsConstants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import type { ManagedInstallationDto } from "../../shared/contracts/catalog.js";
import type {
  OperationCatalogRef,
  OperationItemPlan,
  OperationPlan,
} from "../../shared/contracts/operations.js";
import type { TreeDigestResult } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import type { DirectoryVerification } from "../catalog/adopt.js";
import { computeTreeDigest, SCAN_DIGEST_EXCLUSIONS } from "../identity/tree-digest.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import {
  classifyOwnership,
  detectHubManagedMarker,
  findDeepestApprovedRoot,
  type OwnershipClassification,
} from "../policy/ownership.js";
import {
  checkOperationAllowed,
  type OperationBlocker,
  type PermissionPolicy,
} from "../policy/permissions.js";
import {
  checkSafeRelativePath,
  resolveLiveBoundaries,
  verifyPathWithinBoundaries,
  type BoundarySet,
} from "../storage/boundary.js";
import {
  describeOperationBlocker,
  digestsMatch,
  isCatalogError,
  isCatalogSuspension,
  isLinkType,
  isManagedOperation,
  permissionForOperation,
  verifyPlanIntegrity,
  type CatalogReader,
  type InstallationLookup,
  type LiveItemCheck,
} from "./planner.js";

/**
 * Unfinished copies wait beside their target under this prefix, so that a
 * single rename within one directory puts them in place.
 */
export const STAGING_PREFIX = ".hub-stage-";

/** The content a managed copy is meant to have. */
export interface ExpectedRevision {
  /** Null when only the digest is known, e.g. from an older journal record. */
  revisionId: string | null;
  treeDigest: string;
}

/**
 * Compares a managed copy with a revision by the rules of the catalog, shared by
 * preflight, execution and rollback. An installed copy may have environments
 * such as `.venv` that its skill created since; one that is `fresh` may not,
 * since nobody can have used it yet.
 */
export async function verifyManagedCopy(
  dirPath: string,
  { revisionId, treeDigest }: ExpectedRevision,
  opts: {
    os: SupportedOs;
    boundaryRealDirs: readonly string[];
    catalog: Pick<CatalogReader, "getRevisionDetail"> | null;
    fresh?: boolean;
  },
): Promise<DirectoryVerification> {
  const { os, boundaryRealDirs, catalog, fresh = false } = opts;
  // Loaded on demand: they bring SQLite along, which no other operation needs.
  const { loadExpectedContent, verifyDirectoryMatchesManifest } =
    await import("../catalog/adopt.js");
  const { CATALOG_DIGEST_EXCLUSIONS, CATALOG_VERIFICATION_DIGEST_EXCLUSIONS } =
    await import("../catalog/drift.js");
  const manifests =
    catalog === null || revisionId === null
      ? undefined
      : { readManifest: async () => (await catalog.getRevisionDetail(revisionId)).manifest };
  return verifyDirectoryMatchesManifest(
    dirPath,
    await loadExpectedContent(treeDigest, os, manifests),
    {
      os,
      exclusions: fresh ? CATALOG_DIGEST_EXCLUSIONS : CATALOG_VERIFICATION_DIGEST_EXCLUSIONS,
      boundaryRealDirs,
    },
  );
}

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
  | "invalid-destination"
  /** Undoing the operation would have to move entries between volumes. */
  | "cross-volume-unsupported"
  /** The catalog is missing or unreadable, so it can vouch for nothing. */
  | "catalog-unavailable"
  /** The catalog cannot be trusted as it is, so who manages what is unknown. */
  | "catalog-suspended"
  /** The skill, revision or installation is no longer what was planned. */
  | "catalog-changed";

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

/** Everything in it comes from the live stores, never from a snapshot. */
export interface LiveInput {
  policy: PermissionPolicy;
  homeDir: string;
  projectPaths: readonly string[];
  approvedRootPaths: readonly string[];
  /** Stored records enabling repointing detection (CR1 finding 7) and scoped ownership (finding 10). */
  projects?: readonly { id: string; path: string }[];
  approvedRoots?: readonly { path: string; realPath: string }[];
  archiveDir: string;
  /** The Hub's own state, where nothing may be installed; `archiveDir` by default. */
  stateDir?: string;
  /**
   * The catalog record of a real path, which alone makes it hub-managed. When
   * supplied, a marker file without one counts for nothing.
   */
  lookupInstallationByRealPath?: InstallationLookup;
  /** The managed kinds are refused without it, or without the lookup. */
  catalog?: CatalogReader;
}

export interface PreflightInput extends LiveInput {
  plan: OperationPlan;
  /** The digest the user confirmed; always pass it when applying a plan. */
  expectedPlanDigest?: string;
  now?: Date;
}

/** Ends the checks of one item; the first broken assumption voids the rest. */
class Refusal extends Error {
  constructor(
    readonly code: PreflightFailureCode,
    message: string,
    readonly path: string,
    /** Set when ownership was the reason or had been settled already. */
    readonly classification: OwnershipClassification | null = null,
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
  stateDir: string;
  lookupInstallation: InstallationLookup | null;
  catalog: CatalogReader | null;
  warnings: string[];
}

async function liveContext(input: LiveInput, os: SupportedOs): Promise<LiveContext> {
  return {
    os,
    policy: input.policy,
    homeRealPath: await fs.realpath(input.homeDir).catch(() => input.homeDir),
    boundaries: await resolveLiveBoundaries({ ...input, os }),
    projects: input.projects ?? [],
    approvedRoots: input.approvedRoots ?? [],
    archiveDir: input.archiveDir,
    stateDir: input.stateDir ?? input.archiveDir,
    lookupInstallation:
      input.lookupInstallationByRealPath === undefined
        ? null
        : refusingSuspension(input.lookupInstallationByRealPath),
    catalog: input.catalog ?? null,
    warnings: [],
  };
}

/** Turns the refusal of a suspended catalog into one of the item being checked. */
function refusingSuspension(lookup: InstallationLookup): InstallationLookup {
  return async (realPath) => {
    try {
      return await lookup(realPath);
    } catch (error) {
      throw isCatalogSuspension(error)
        ? new Refusal("catalog-suspended", error.message, realPath)
        : error;
    }
  };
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
  const { plan } = input;
  const now = input.now ?? new Date();
  let warnings: string[] = [];
  const failures = checkPlan(input, now);

  if (failures.length === 0) {
    const context = await liveContext(input, plan.os);
    warnings = context.warnings;
    for (const item of plan.items) {
      try {
        await (isManagedOperation(item.kind)
          ? checkManagedItem(item, context)
          : item.kind === "restore"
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

/**
 * The checks of preflight for one managed item that is still being planned, so
 * that a plan without blockers passes preflight unless something changes.
 */
export async function inspectManagedItem(
  item: OperationItemPlan,
  input: LiveInput & { os: SupportedOs },
): Promise<LiveItemCheck> {
  try {
    const classification = await checkManagedItem(item, await liveContext(input, input.os));
    return { refusals: [], classification };
  } catch (error) {
    if (!(error instanceof Refusal)) {
      throw error;
    }
    return { refusals: [error.message], classification: error.classification };
  }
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

  const classification = classifyOwnership({
    ...findDeepestApprovedRoot(lexicalPath, context),
    lexicalPath,
    resolvedPath,
    linkType,
    sourceKinds: [],
    issues: [],
    os: context.os,
    fsWritable,
    hasHubManagedMarker,
    ...(await hubManagedEvidence(resolvedPath, context)),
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
  const classification = classifyOwnership({
    ...findDeepestApprovedRoot(destinationPath, context),
    lexicalPath: destinationPath,
    resolvedPath: parent.entryRealPath,
    linkType: target.linkType,
    sourceKinds: [],
    issues: [],
    os: context.os,
    fsWritable: null,
    ...(await hubManagedEvidence(parent.entryRealPath, context)),
  });
  assertAuthorized(item, classification, parent, null, context);
}

/** Without a catalog to ask nothing is said, and the marker keeps deciding. */
async function hubManagedEvidence(
  realPath: string | null,
  { lookupInstallation }: LiveContext,
): Promise<{ hubManagedVerified?: boolean }> {
  return lookupInstallation === null
    ? {}
    : { hubManagedVerified: realPath !== null && (await lookupInstallation(realPath)) !== null };
}

/** deploy-managed and update-managed: the catalog first, then the place on disk. */
async function checkManagedItem(
  item: OperationItemPlan,
  context: LiveContext,
): Promise<OwnershipClassification> {
  const { catalogRef: ref, target } = item;
  const { catalog, lookupInstallation } = context;
  if (ref === undefined) {
    throw new Refusal("catalog-changed", "the plan names no catalog revision", target.lexicalPath);
  }
  if (catalog === null || lookupInstallation === null) {
    throw new Refusal("catalog-unavailable", "no skill catalog is configured", target.lexicalPath);
  }
  const installations = await checkCatalogRef(ref, catalog, target.lexicalPath);
  return item.kind === "deploy-managed"
    ? checkDeployItem(item, catalog, lookupInstallation, context)
    : checkUpdateItem(item, ref, installations, catalog, lookupInstallation, context);
}

/** Returns the installations of the skill once skill and revision are confirmed. */
async function checkCatalogRef(
  ref: OperationCatalogRef,
  catalog: CatalogReader,
  lexicalPath: string,
): Promise<readonly ManagedInstallationDto[]> {
  const refuse = (code: PreflightFailureCode, message: string): never => {
    throw new Refusal(code, message, lexicalPath);
  };
  try {
    const { initialized, suspended, suspendReason } = await catalog.getHealth();
    if (suspended || !initialized) {
      refuse(
        suspended ? "catalog-suspended" : "catalog-unavailable",
        suspended
          ? `the skill catalog is suspended: ${suspendReason ?? "unknown reason"}`
          : "the skill catalog does not exist",
      );
    }
    const { skill, revisions, installations } = await catalog.getSkillDetail(ref.skillId);
    if (skill.lifecycleState !== "active") {
      refuse("catalog-changed", `the skill ${skill.slug} is retired`);
    }
    const revision = revisions.find(({ revisionId }) => revisionId === ref.revisionId);
    if (revision === undefined) {
      refuse(
        "catalog-changed",
        `revision ${ref.revisionId} does not belong to skill ${ref.skillId}`,
      );
    }
    if (revision?.treeDigest !== ref.treeDigest) {
      refuse("catalog-changed", "the plan and the revision name different contents");
    }
    // Reads and verifies the manifest, without which nothing can be written out.
    await catalog.getRevisionDetail(ref.revisionId);
    return installations;
  } catch (error) {
    throw catalogRefusal(error, lexicalPath) ?? error;
  }
}

/** Null for anything but a refusal or failure of the catalog itself. */
function catalogRefusal(error: unknown, lexicalPath: string): Refusal | null {
  if (!isCatalogError(error)) {
    return null;
  }
  const isGone = error.code === "skill-not-found" || error.code === "revision-not-found";
  const code = isCatalogSuspension(error)
    ? "catalog-suspended"
    : isGone
      ? "catalog-changed"
      : "catalog-unavailable";
  return new Refusal(code, error.message, lexicalPath);
}

/** The directory must not exist yet, neither on disk nor in the catalog. */
async function checkDeployItem(
  item: OperationItemPlan,
  catalog: CatalogReader,
  lookupInstallation: InstallationLookup,
  context: LiveContext,
): Promise<OwnershipClassification> {
  const { destinationPath } = item;
  const { os } = context;
  const p = pathModuleFor(os);
  if (destinationPath === null || !p.isAbsolute(destinationPath)) {
    throw new Refusal(
      "invalid-destination",
      "the plan names no destination",
      item.target.lexicalPath,
    );
  }
  const name = p.basename(destinationPath);
  if (
    p.normalize(destinationPath) !== destinationPath ||
    !checkSafeRelativePath(name, "win32").allowed ||
    name.startsWith(STAGING_PREFIX)
  ) {
    throw new Refusal("invalid-destination", "the name is not usable", destinationPath);
  }
  const parent = await locateParent(destinationPath, "invalid-destination", context);
  await assertOutsideHubState(destinationPath, parent.entryRealPath, context);
  await assertVacant(destinationPath);
  const recorded = await lookupInstallation(parent.entryRealPath);
  if (recorded !== null) {
    throw new Refusal(
      "catalog-changed",
      `the catalog already has a managed installation here (${recorded.installationId})`,
      destinationPath,
    );
  }
  await assertOutsideInstallations(destinationPath, parent.entryRealPath, catalog, os);
  const classification = classifyOwnership({
    ...findDeepestApprovedRoot(destinationPath, context),
    lexicalPath: destinationPath,
    resolvedPath: parent.entryRealPath,
    linkType: "directory",
    sourceKinds: [],
    issues: [],
    os,
    fsWritable: null,
    hubManagedVerified: false,
  });
  assertAuthorized(item, classification, parent, null, context);
  await assertCanBeArchived(destinationPath, parent.entryRealPath, classification, context);
  return classification;
}

/**
 * One installation inside another would make the outer one drift, and updating
 * or rolling back the outer one would take the inner one away.
 */
async function assertOutsideInstallations(
  lexicalPath: string,
  realPath: string,
  catalog: CatalogReader,
  os: SupportedOs,
): Promise<void> {
  const managed = await catalog.listManagedRealPaths().catch((error: unknown) => {
    throw catalogRefusal(error, lexicalPath) ?? error;
  });
  for (const existing of managed ?? []) {
    if (isPathInside(existing, realPath, os) || isPathInside(realPath, existing, os)) {
      throw new Refusal(
        "invalid-destination",
        `the target overlaps a managed installation: ${existing}`,
        lexicalPath,
      );
    }
  }
}

/**
 * Rolling a deployment back moves the copy into the archive, and entries are
 * only ever moved within one volume. Installing on another one works, but
 * nothing could undo it afterwards.
 */
async function assertCanBeArchived(
  lexicalPath: string,
  realPath: string,
  classification: OwnershipClassification,
  { archiveDir, os }: LiveContext,
): Promise<void> {
  const parentPath = pathModuleFor(os).dirname(realPath);
  if ((await deviceOf(parentPath, os)) !== (await deviceOf(archiveDir, os))) {
    throw new Refusal(
      "cross-volume-unsupported",
      `the target is on another volume than the archive (${archiveDir}), ` +
        "so the installation could not be rolled back",
      lexicalPath,
      classification,
    );
  }
}

/** The volume a directory is on, or would be on once it is created. */
async function deviceOf(dirPath: string, os: SupportedOs): Promise<number> {
  try {
    return (await fs.stat(dirPath)).dev;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parentPath = pathModuleFor(os).dirname(dirPath);
    // A dangling link is there, although nothing can be created through it.
    if (code === "ENOENT" && parentPath !== dirPath && (await lstatOrNull(dirPath)) === null) {
      return deviceOf(parentPath, os);
    }
    throw new Refusal(
      "invalid-destination",
      `the volume of this directory could not be determined (${code ?? "unknown error"})`,
      dirPath,
    );
  }
}

/** The directory must be exactly the unchanged copy that the catalog has on record. */
async function checkUpdateItem(
  item: OperationItemPlan,
  ref: OperationCatalogRef,
  installations: readonly ManagedInstallationDto[],
  catalog: CatalogReader,
  lookupInstallation: InstallationLookup,
  context: LiveContext,
): Promise<OwnershipClassification> {
  const { os } = context;
  const { lexicalPath } = item.target;
  const refuse = (code: PreflightFailureCode, message: string): Refusal =>
    new Refusal(code, message, lexicalPath);
  const samePath = (left: string, right: string): boolean =>
    normalizePathForId(left, os) === normalizePathForId(right, os);

  const installation = installations.find((entry) => entry.installationId === ref.installationId);
  if (installation === undefined) {
    throw refuse("catalog-changed", "the catalog has no record of this installation");
  }
  if (
    installation.installedTreeDigest !== ref.previousTreeDigest ||
    installation.installedRevisionId !== ref.previousRevisionId ||
    installation.markerNonce !== (ref.previousMarkerNonce ?? null) ||
    !samePath(installation.lexicalPath, lexicalPath)
  ) {
    throw refuse("catalog-changed", "the record of this installation changed since planning");
  }

  const parent = await locateParent(lexicalPath, "target-missing", context);
  const stats = await lstatOrNull(lexicalPath);
  if (stats === null) {
    throw refuse("target-missing", "the installation no longer exists");
  }
  assertEntryType(stats, item, lexicalPath);
  const live = await verifyPathWithinBoundaries(lexicalPath, context.boundaries, os);
  if (!live.allowed) {
    throw refuse(
      "outside-boundary",
      `the target is not inside an approved boundary (${live.reason})`,
    );
  }
  const { realPath } = live;
  if (!samePath(realPath, installation.realPath)) {
    throw refuse(
      "symlink-target-changed",
      `the path now leads to ${realPath} instead of ${installation.realPath}`,
    );
  }
  await assertOutsideHubState(lexicalPath, realPath, context);

  const recorded = await lookupInstallation(realPath);
  const classification = classifyOwnership({
    ...findDeepestApprovedRoot(lexicalPath, context),
    lexicalPath,
    resolvedPath: realPath,
    linkType: "directory",
    sourceKinds: [],
    issues: [],
    os,
    fsWritable: (await probeDirectory(realPath, os)).writable,
    hasHubManagedMarker: await detectHubManagedMarker(realPath),
    hubManagedVerified: recorded !== null,
  });
  assertAuthorized(item, classification, parent, stats, context);
  if (recorded?.installationId !== installation.installationId) {
    throw refuse("ownership-changed", "another installation is on record for this directory");
  }
  // The permission is about the content, but replacing it renames the directory.
  if (allowsEntryRemoval(parent.probe, stats.uid) !== true) {
    throw refuse("parent-not-writable", "the containing directory does not allow replacing it");
  }

  const content = await verifyManagedCopy(
    lexicalPath,
    {
      revisionId: installation.installedRevisionId,
      treeDigest: installation.installedTreeDigest,
    },
    { os, boundaryRealDirs: context.boundaries.real, catalog },
  );
  assertUnchanged(lexicalPath, content.live, content.matches);
  // After the content, whose finding says more than what an earlier check left.
  if (installation.driftState !== "current") {
    throw refuse(
      "catalog-changed",
      `the installation is recorded as ${installation.driftState}; verify it again first`,
    );
  }

  if (item.backupPath === null) {
    throw refuse("invalid-destination", "the plan names no archive path");
  }
  await assertInsideArchive(item.backupPath, context);
  await assertVacant(item.backupPath);
  return classification;
}

/** Installing into the catalog or the archive would damage what they vouch for. */
async function assertOutsideHubState(
  lexicalPath: string,
  realPath: string,
  { stateDir, os }: LiveContext,
): Promise<void> {
  const realStateDir = (await resolveExistingPart(stateDir, os)) ?? stateDir;
  const overlaps = [
    [stateDir, lexicalPath],
    [realStateDir, realPath],
  ].some(([hub = "", place = ""]) => isPathInside(hub, place, os) || isPathInside(place, hub, os));
  if (overlaps) {
    throw new Refusal(
      "invalid-destination",
      "the target overlaps the Hub's own state directory",
      lexicalPath,
    );
  }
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
      classification,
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
    ...SCAN_DIGEST_EXCLUSIONS,
    boundaryRealDirs,
  });
  assertUnchanged(dirPath, live, live.digest === treeDigest);
}

function assertUnchanged(dirPath: string, live: TreeDigestResult, matches: boolean): void {
  if (!live.complete) {
    throw new Refusal(
      "content-changed",
      `the content can no longer be verified: ${live.incompleteReasons.join(", ")}`,
      dirPath,
    );
  }
  if (!matches) {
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
