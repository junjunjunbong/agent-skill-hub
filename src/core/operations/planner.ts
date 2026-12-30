import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  CatalogRevisionDto,
  CatalogSkillDetailDto,
  ManagedInstallationDto,
} from "../../shared/contracts/catalog.js";
import type {
  BackupMappingRecord,
  JournalRecord,
  OperationCatalogRef,
  OperationItemPlan,
  OperationKind,
  OperationPermission,
  OperationPlan,
  OperationRiskLevel,
} from "../../shared/contracts/operations.js";
import type { ScanSnapshot, SnapshotRootDto } from "../../shared/contracts/scans.js";
import type {
  InstanceLinkType,
  PlatformObservationDto,
  SkillInstanceDto,
  SkillIssueCode,
  SkillScope,
} from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
// Types only: loading the catalog loads SQLite, which nothing else here needs.
import type { CatalogService } from "../catalog/service.js";
import {
  buildReverseDependencyIndex,
  type DependencyImpact,
  type ReverseDependencyInput,
} from "../identity/dependencies.js";
import { recordedTreeDigest } from "../identity/tree-digest.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId, pathModuleFor, rootIdFor } from "../paths.js";
import {
  classifyObservationOwnership,
  classifyOwnership,
  findDeepestApprovedRoot,
  isProtectedOwnership,
  OWNERSHIP_REASON,
  type OwnershipClassification,
  type OwnershipInput,
} from "../policy/ownership.js";
import {
  checkOperationAllowed,
  type OperationBlocker,
  type PermissionPolicy,
} from "../policy/permissions.js";
import { checkSafeRelativePath, type BoundarySet } from "../storage/boundary.js";

export const DEFAULT_PLAN_TTL_MS = 10 * 60 * 1000;

const PERMISSION_FOR_KIND: Record<OperationKind, OperationPermission> = {
  "unlink-symlink": "unlink-owned",
  "remove-broken-symlink": "unlink-owned",
  archive: "archive-owned",
  restore: "restore-owned",
  "deploy-managed": "install-managed",
  "update-managed": "update-managed",
};

/** The grant a kind of operation needs on the location it changes. */
export function permissionForOperation(kind: OperationKind): OperationPermission {
  return PERMISSION_FOR_KIND[kind];
}

/** The kinds that install a catalog revision; the catalog decides about both. */
export type ManagedOperationKind = "deploy-managed" | "update-managed";

export function isManagedOperation(kind: OperationKind): kind is ManagedOperationKind {
  return kind === "deploy-managed" || kind === "update-managed";
}

/** The reads that planning and preflight need; `CatalogService` satisfies it. */
export type CatalogReader = Pick<
  CatalogService,
  "getHealth" | "getSkillDetail" | "getRevisionDetail" | "listManagedRealPaths"
>;

/**
 * The catalog record that alone makes the directory at a real path hub-managed.
 * Null says that there is none; a catalog that cannot tell has to reject.
 */
export type InstallationLookup = (
  realPath: string,
) => ManagedInstallationDto | null | Promise<ManagedInstallationDto | null>;

/** Whether the catalog itself refused or failed, as opposed to a bug. */
export function isCatalogError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && error.name === "CatalogServiceError";
}

/** Whether the catalog refuses to answer because it cannot be trusted as it is. */
export function isCatalogSuspension(
  error: unknown,
): error is Error & { code: "catalog-suspended" } {
  return isCatalogError(error) && error.code === "catalog-suspended";
}

export function isLinkType(linkType: InstanceLinkType): boolean {
  return linkType === "symlink" || linkType === "junction";
}

const BLOCKER_MESSAGES: Record<OperationBlocker, string> = {
  "permission-not-granted": "no grant on this location allows the operation",
  "protected-source":
    "the source is managed by a plugin, vendor or system, or lies outside the approved boundary",
  "read-only-source": "the source is read-only",
  "write-authority-unverified": "write access to the source was never verified",
  "parent-directory-read-only": "the containing directory is not writable",
  "parent-directory-unverified": "write access to the containing directory could not be verified",
  "content-not-readable": "the content may not be read",
  "not-a-link": "the target is not a symlink or junction",
  "not-hub-managed": "the target is not managed by the Hub",
};

export function describeOperationBlocker(blocker: OperationBlocker, kind: OperationKind): string {
  const message = BLOCKER_MESSAGES[blocker];
  return blocker === "permission-not-granted"
    ? `${message} (needs ${permissionForOperation(kind)})`
    : message;
}

export interface PlanOperationInput {
  /** Null when no scan has run yet; the plan is then blocked. */
  snapshot: ScanSnapshot | null;
  kind: OperationKind;
  /** Targets of every kind except `restore`. */
  selectedInstanceIds?: readonly string[];
  /** `restore` only: the journaled operation to undo. */
  restoreOperationId?: string;
  /** `restore` only: a subset of its items; everything not yet restored by default. */
  restoreItemIds?: readonly string[];
  /** `restore` only: where `restoreOperationId` is looked up. */
  journalRecords?: readonly JournalRecord[];
  /** The Hub's own archive directory, never a caller-chosen destination. */
  archiveDir: string;
  policy: PermissionPolicy;
  /** Live boundaries. Without them only the snapshot's recorded paths are checked. */
  boundaries?: BoundarySet;
  /** The approvals behind `boundaries`; the snapshot's own list by default. */
  projects?: readonly { path: string }[];
  approvedRoots?: readonly { path: string }[];
  /**
   * Whether the catalog has a record for a real path. When supplied it settles
   * who is hub-managed and a marker found by the scan counts for nothing.
   * `planOperationWithCatalog` derives it from its lookup.
   */
  isHubManaged?: (realPath: string) => boolean;
  /** Conditions outside the targets that the user should see with the plan. */
  extraWarnings?: readonly string[];
  now?: Date;
  ttlMs?: number;
  /** Marks a plan made for export; preflight refuses to execute it. */
  dryRunOnly?: boolean;
}

/** Names the home directory where the id of a target root is expected. */
export const HOME_TARGET_ROOT_ID = "home";

/** `deploy-managed`: which revision goes where, by ids and one checked relative path. */
export interface DeployRequest {
  skillId: string;
  revisionId: string;
  /**
   * `HOME_TARGET_ROOT_ID`, or the id of a project, of an approved root or of a
   * root in the snapshot.
   */
  targetRootId: string;
  /** Below that root, with `/` between names; the last one is created. */
  relativePath: string;
  /** Defaults to the platform observing the location, if there is exactly one. */
  platformId?: string | undefined;
  /** Nothing is written by default. */
  writeMarker?: boolean | undefined;
}

/** `update-managed`: the installation decides the location and the skill. */
export interface UpdateRequest {
  installationId: string;
  revisionId: string;
  /** By default the updated copy has a marker if the installation had one. */
  writeMarker?: boolean | undefined;
}

export interface PlanWithCatalogInput extends Omit<
  PlanOperationInput,
  "isHubManaged" | "boundaries" | "projects" | "approvedRoots"
> {
  os: SupportedOs;
  homeDir: string;
  boundaries: BoundarySet;
  projects: readonly { id?: string; path: string }[];
  approvedRoots: readonly { id?: string; path: string; realPath?: string }[];
  /** Asked for every location whose ownership matters, whatever the kind. */
  lookupInstallationByRealPath?: InstallationLookup;
  /** Without it both managed kinds are blocked. */
  catalog?: CatalogReader;
  deploy?: DeployRequest;
  update?: UpdateRequest;
  /**
   * Checks a managed item on the live filesystem, as preflight will. Passed in
   * so that planning cannot come to another verdict than preflight.
   */
  checkLive: (item: OperationItemPlan) => Promise<LiveItemCheck>;
}

export interface LiveItemCheck {
  /** Why the item cannot be applied right now; empty when it can. */
  refusals: string[];
  /** Who manages the target; null when a refusal came before that was known. */
  classification: OwnershipClassification | null;
}

/** Drops undefined members and orders keys, so equal values serialize equally. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, member]) => [key, sortKeys(member)]),
  );
}

/**
 * SHA-256 over the canonical form of the whole plan except the digest itself.
 * Covering every field, including the displayed risk level, means nothing the
 * user saw when confirming can differ from what is applied.
 *
 * This is not a signature: whoever can rewrite a plan can also recompute it.
 * The protection comes from comparing it with the digest that was confirmed.
 */
export function computePlanDigest(planWithoutDigest: Omit<OperationPlan, "planDigest">): string {
  return sha256Hex(JSON.stringify(sortKeys({ ...planWithoutDigest, planDigest: undefined })));
}

/** Whether two digests are equal, compared in constant time. */
export function digestsMatch(left: unknown, right: unknown): boolean {
  if (typeof left !== "string" || typeof right !== "string") {
    return false;
  }
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether the plan still matches its own digest. */
export function verifyPlanIntegrity(plan: OperationPlan): boolean {
  return digestsMatch(plan.planDigest, computePlanDigest(plan));
}

/** The plan as deterministic, readable JSON for the dry-run export. */
export function exportPlanJson(plan: OperationPlan): string {
  return `${JSON.stringify(sortKeys(plan), null, 2)}\n`;
}

interface PlanDraft {
  items: OperationItemPlan[];
  blockers: string[];
  warnings: string[];
  highRisk: boolean;
}

/** A plan request whose snapshot is known to exist. */
type ReadyInput = PlanOperationInput & { snapshot: ScanSnapshot };

/**
 * Describes one operation without touching the filesystem. Targets come only
 * from snapshot instances or journal records, looked up by id, and archive
 * paths are generated here, so no caller-supplied path reaches a plan.
 *
 * Never throws for a refused request: every reason is listed in `blockers`,
 * and a plan with blockers cannot pass preflight. Snapshots go stale, so an
 * unblocked plan is a proposal that `preflightPlan` must re-validate.
 *
 * The managed kinds need the catalog and the disk, so here they are always
 * blocked; see `planOperationWithCatalog`.
 */
export function planOperation(input: PlanOperationInput): OperationPlan {
  const { snapshot, kind } = input;
  const os = snapshot?.os ?? toSupportedOs(process.platform);
  let draft: PlanDraft;
  if (isManagedOperation(kind)) {
    draft = emptyDraft(NO_CATALOG);
  } else if (snapshot === null) {
    draft = emptyDraft("No scan snapshot is available; run a scan first.");
  } else {
    const ready = { ...input, snapshot };
    draft = kind === "restore" ? draftRestore(ready) : draftForInstances(ready);
  }
  return finishPlan(input, draft, os, newPlanId());
}

/**
 * Plans every kind with the catalog as the authority on what is hub-managed.
 * Changes nothing, but unlike `planOperation` it looks at the disk for the
 * managed kinds, whose targets no snapshot can vouch for.
 *
 * Like there, every refusal ends up in `blockers`, also that of a suspended
 * catalog. Rejects only when the catalog cannot answer
 * `lookupInstallationByRealPath` for another reason, such as being busy.
 */
export async function planOperationWithCatalog(
  input: PlanWithCatalogInput,
): Promise<OperationPlan> {
  const { kind } = input;
  if (!isManagedOperation(kind)) {
    let isHubManaged: Awaited<ReturnType<typeof resolveHubManaged>>;
    try {
      isHubManaged = await resolveHubManaged(input);
    } catch (error) {
      if (!isCatalogSuspension(error)) {
        throw error;
      }
      const blocker = `It is unknown whether the Hub manages the target: ${error.message}`;
      return finishPlan(input, emptyDraft(blocker), input.os, newPlanId());
    }
    return planOperation({ ...input, ...(isHubManaged === undefined ? {} : { isHubManaged }) });
  }
  const planId = newPlanId();
  return finishPlan(input, await draftManaged(input, kind, planId), input.os, planId);
}

const NO_CATALOG = "No skill catalog is configured, so nothing can be installed from it.";

function newPlanId(): string {
  return `plan-${randomUUID()}`;
}

function finishPlan(
  input: Omit<PlanOperationInput, "projects" | "approvedRoots">,
  draft: PlanDraft,
  os: SupportedOs,
  planId: string,
): OperationPlan {
  const { snapshot, kind } = input;
  const now = input.now ?? new Date();
  const plan: Omit<OperationPlan, "planDigest"> = {
    schemaVersion: 1,
    planId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_PLAN_TTL_MS)).toISOString(),
    snapshotId: snapshot?.scanId ?? "",
    os,
    policyVersion: input.policy.policyVersion,
    kind,
    items: draft.items,
    riskLevel: draft.highRisk ? "high" : BASE_RISK[kind],
    blockers: unique(draft.blockers),
    warnings: unique([
      ...(input.extraWarnings ?? []),
      ...draft.warnings,
      ...draft.items.flatMap((item) =>
        item.warnings.map((warning) => `${item.target.lexicalPath}: ${warning}`),
      ),
    ]),
    dryRunOnly: input.dryRunOnly ?? false,
  };
  return { ...plan, planDigest: computePlanDigest(plan) };
}

/** Archiving or unlinking a working skill takes it away from someone. */
const BASE_RISK: Record<OperationKind, OperationRiskLevel> = {
  "unlink-symlink": "medium",
  "remove-broken-symlink": "low",
  archive: "medium",
  restore: "low",
  "deploy-managed": "medium",
  "update-managed": "medium",
};

function emptyDraft(...blockers: string[]): PlanDraft {
  return { items: [], blockers, warnings: [], highRisk: false };
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function newItemId(): string {
  // Unique across operations, so a restore can keep the id of the item it undoes.
  return `item-${randomBytes(6).toString("hex")}`;
}

function draftForInstances(input: ReadyInput): PlanDraft {
  const { snapshot, kind } = input;
  const { os } = snapshot;
  const p = pathModuleFor(os);
  const selectedIds = unique(input.selectedInstanceIds ?? []);
  if (selectedIds.length === 0) {
    return emptyDraft("No target instance was selected.");
  }

  const draft = emptyDraft();
  const instanceById = new Map(snapshot.instances.map((instance) => [instance.id, instance]));
  const variantById = new Map(snapshot.variants.map((variant) => [variant.id, variant]));
  const dependencies = buildReverseDependencyIndex(snapshot);
  const locations: { lexicalPath: string; realPath: string }[] = [];

  for (const instanceId of selectedIds) {
    const instance = instanceById.get(instanceId);
    if (instance === undefined) {
      draft.blockers.push(`Unknown instance in the current snapshot: ${instanceId}`);
      continue;
    }
    const { lexicalPath, linkType } = instance;
    const variant = variantById.get(instance.variantId);
    const observations = snapshot.observations.filter((entry) => entry.instanceId === instanceId);
    const isLink = isLinkType(linkType);
    const isBrokenLink =
      isLink && (instance.resolvedPath === null || hasIssue(instance, "broken-symlink"));
    const realPath =
      isLink || instance.resolvedPath === null
        ? realLocationOf(snapshot, instance.sourceRootId, lexicalPath)
        : instance.resolvedPath;
    const classification =
      kind === "remove-broken-symlink" && isBrokenLink
        ? classifyBrokenLink(input, instance, observations)
        : settleHubManaged(
            input,
            instance,
            observations,
            recordedClassification(instance, observations),
          );

    const refusals = [
      ...kindRefusals(kind, instance, isLink, isBrokenLink),
      ...locationRefusals(input, lexicalPath, realPath),
      ...authorityRefusals(input, classification, linkType, realPath),
    ];
    // The entry of a broken link may be removed as long as the link itself is
    // inside the boundary, which locationRefusals has just checked.
    if (kind !== "remove-broken-symlink" && hasIssue(instance, "path-escape")) {
      refusals.push("the path escapes its approved boundary (H012)");
    }
    if (
      [lexicalPath, realPath].some(
        (entry) =>
          isPathInside(entry, input.archiveDir, os) || isPathInside(input.archiveDir, entry, os),
      )
    ) {
      refusals.push("the target overlaps the Hub's own archive directory");
    }
    draft.blockers.push(...refusals.map((refusal) => `${lexicalPath}: ${refusal}`));
    locations.push({ lexicalPath, realPath });

    const impact = dependencies.dependentsOf(instanceId, { throughLinks: false });
    const sharedPlatformIds = sharedRootPlatforms(snapshot, [
      instance.sourceRootId,
      ...observations.map((entry) => entry.rootId),
    ]);
    const treeDigest = isLink ? null : (recordedTreeDigest(variant, instance) ?? null);
    const warnings = impactWarnings(impact, sharedPlatformIds);
    if (!isLink && treeDigest === null) {
      warnings.push(UNVERIFIABLE_CONTENT);
    }
    if (isLink && hasIssue(instance, "external-symlink-target")) {
      warnings.push("The link points outside every approved root; only the link may be touched.");
    }
    draft.highRisk ||=
      isHighImpact(impact, sharedPlatformIds, new Set(selectedIds)) ||
      hasIssue(instance, "external-symlink-target") ||
      hasIssue(instance, "path-escape") ||
      (kind === "archive" && impact.unknownExternalDependents);

    const backupPath = archivePathFor(input, variant?.name ?? p.basename(lexicalPath), instance);
    draft.items.push({
      itemId: newItemId(),
      kind,
      target: {
        instanceId,
        lexicalPath,
        resolvedPath: instance.resolvedPath,
        linkType,
        symlinkTarget: instance.symlinkTarget,
        treeDigest,
        skillMdHash: variant?.skillMdHash || null,
        rootId: instance.sourceRootId,
        ownership: classification.ownership,
        writeAuthority: classification.writeAuthority,
      },
      // Archiving moves the entry to its backup; removing a link keeps a copy there.
      destinationPath: kind === "archive" ? backupPath : null,
      backupPath,
      affectedInstanceIds: unique([instanceId, ...impact.dependentInstanceIds]).sort(),
      affectedPlatformIds: impact.allPlatformIds,
      unknownExternalDependents: impact.unknownExternalDependents,
      warnings,
    });
  }

  // Moving one target would pull another out from under the same operation.
  for (const [index, left] of locations.entries()) {
    for (const right of locations.slice(index + 1)) {
      if (
        isPathInside(left.realPath, right.realPath, os) ||
        isPathInside(right.realPath, left.realPath, os)
      ) {
        draft.blockers.push(
          `Selected targets overlap: ${left.lexicalPath} and ${right.lexicalPath}`,
        );
      }
    }
  }
  return draft;
}

const UNVERIFIABLE_CONTENT =
  "No complete content digest is recorded, so later content changes cannot be detected.";

function draftRestore(input: ReadyInput): PlanDraft {
  const { snapshot, restoreOperationId } = input;
  const { os } = snapshot;
  if (restoreOperationId === undefined) {
    return emptyDraft("No operation to restore was selected.");
  }
  const record = input.journalRecords?.find((entry) => entry.operationId === restoreOperationId);
  if (record === undefined) {
    return emptyDraft(`No journal record exists for operation ${restoreOperationId}.`);
  }
  if (record.kind === "restore") {
    return emptyDraft(`Operation ${restoreOperationId} is itself a restore and has no backup.`);
  }
  if (isManagedOperation(record.kind)) {
    // Moving files alone would leave the catalog with a wrong record.
    return emptyDraft(
      `Operation ${restoreOperationId} installed a catalog revision; roll it back instead.`,
    );
  }

  const draft = emptyDraft();
  if (record.state === "ROLLED_BACK") {
    draft.blockers.push(`Operation ${restoreOperationId} was already restored by a rollback.`);
  } else if (record.state !== "COMMITTED") {
    draft.blockers.push(
      `Operation ${restoreOperationId} is ${record.state}; only a committed operation can be restored.`,
    );
  }
  const mappings = selectMappings(record, input.restoreItemIds, draft);

  const entries = mappings.map((mapping) => {
    const original = record.items.find((item) => item.itemId === mapping.itemId);
    const rootId = original?.target.rootId ?? null;
    return {
      mapping,
      original,
      rootId,
      realPath: realLocationOf(snapshot, rootId, mapping.sourcePath),
      instanceId: original?.target.instanceId ?? `restore:${mapping.itemId}`,
    };
  });

  // The restored entries are gone from an up-to-date snapshot. Adding them back
  // for the query reveals which broken links would start working again.
  const knownIds = new Set(snapshot.instances.map((instance) => instance.id));
  const returning: ReverseDependencyInput["instances"] = entries
    .filter(({ instanceId }) => !knownIds.has(instanceId))
    .map(({ mapping, original, realPath, instanceId }) => ({
      id: instanceId,
      lexicalPath: mapping.sourcePath,
      resolvedPath: isLinkType(mapping.linkType)
        ? (original?.target.resolvedPath ?? null)
        : realPath,
      linkType: mapping.linkType,
      symlinkTarget: mapping.symlinkTarget,
      issues: [],
    }));
  const dependencies = buildReverseDependencyIndex({
    ...snapshot,
    instances: [...snapshot.instances, ...returning],
  });
  const selectedIds = new Set(entries.map(({ instanceId }) => instanceId));

  for (const { mapping, original, rootId, realPath, instanceId } of entries) {
    const { sourcePath, linkType, backupPath } = mapping;
    const roots = rootsById(snapshot, rootId === null ? [] : [rootId]);
    const classification = classifyOwnership({
      ...approvedRootOf(input, sourcePath, roots[0]?.scope),
      lexicalPath: sourcePath,
      resolvedPath: realPath,
      linkType,
      sourceKinds: [],
      issues: [],
      os,
      fsWritable: null,
      ...(input.isHubManaged === undefined
        ? {}
        : { hubManagedVerified: input.isHubManaged(realPath) }),
    });

    const refusals = [
      ...locationRefusals(input, sourcePath, realPath),
      ...authorityRefusals(input, classification, linkType, realPath),
    ];
    if (mapping.restoredAt !== null) {
      refusals.push(`already restored at ${mapping.restoredAt}`);
    }
    if (!isStrictlyInside(input.archiveDir, backupPath, os)) {
      refusals.push("the recorded backup is not inside the archive directory");
    }
    if (isLinkType(linkType) && mapping.symlinkTarget === null) {
      refusals.push("the link target was not recorded");
    }
    if (isOccupiedInNewerSnapshot(snapshot, record, sourcePath)) {
      refusals.push("something already exists at the original location");
    }
    draft.blockers.push(...refusals.map((refusal) => `${sourcePath}: ${refusal}`));

    const originalId = original?.target.instanceId ?? null;
    const impact = dependencies.dependentsOf(instanceId, { throughLinks: false });
    const sharedPlatformIds = sharedRootPlatforms(snapshot, rootId === null ? [] : [rootId]);
    const warnings = impactWarnings(impact, sharedPlatformIds);
    if (!isLinkType(linkType) && mapping.treeDigest === null) {
      warnings.push(UNVERIFIABLE_CONTENT);
    }
    draft.highRisk ||= isHighImpact(impact, sharedPlatformIds, selectedIds);

    draft.items.push({
      // Kept from the original so its backup mapping can be marked as restored.
      itemId: mapping.itemId,
      kind: "restore",
      target: {
        instanceId: originalId,
        lexicalPath: sourcePath,
        resolvedPath: original?.target.resolvedPath ?? null,
        linkType,
        symlinkTarget: mapping.symlinkTarget,
        treeDigest: mapping.treeDigest,
        skillMdHash: original?.target.skillMdHash ?? null,
        rootId,
        ownership: original?.target.ownership ?? classification.ownership,
        writeAuthority: original?.target.writeAuthority ?? classification.writeAuthority,
      },
      destinationPath: sourcePath,
      backupPath,
      affectedInstanceIds: unique([
        ...(originalId === null ? [] : [originalId]),
        ...impact.dependentInstanceIds,
      ]).sort(),
      affectedPlatformIds: unique([
        ...impact.allPlatformIds,
        ...roots.flatMap((root) => root.platformIds),
      ]).sort(),
      unknownExternalDependents: impact.unknownExternalDependents,
      warnings,
    });
  }
  return draft;
}

function selectMappings(
  record: JournalRecord,
  itemIds: readonly string[] | undefined,
  draft: PlanDraft,
): BackupMappingRecord[] {
  if (itemIds !== undefined) {
    const mappingById = new Map(record.backupMappings.map((entry) => [entry.itemId, entry]));
    return unique(itemIds).flatMap((itemId) => {
      const mapping = mappingById.get(itemId);
      if (mapping === undefined) {
        draft.blockers.push(`No backup is recorded for item ${itemId}.`);
        return [];
      }
      return [mapping];
    });
  }
  if (record.backupMappings.length === 0) {
    draft.blockers.push(`Operation ${record.operationId} has no recorded backup.`);
  }
  const remaining = record.backupMappings.filter((mapping) => mapping.restoredAt === null);
  if (remaining.length === 0) {
    // Listed anyway, so the plan names what was already restored.
    return record.backupMappings;
  }
  const restored = record.backupMappings.length - remaining.length;
  if (restored > 0) {
    draft.warnings.push(`${restored} item(s) were already restored and are skipped.`);
  }
  return remaining;
}

/**
 * A snapshot taken before the entry was archived still lists it, which proves
 * nothing. Preflight checks the live path in any case.
 */
function isOccupiedInNewerSnapshot(
  snapshot: ScanSnapshot,
  record: JournalRecord,
  sourcePath: string,
): boolean {
  const key = normalizePathForId(sourcePath, snapshot.os);
  return (
    Date.parse(snapshot.stats.startedAt) > Date.parse(record.updatedAt) &&
    snapshot.instances.some(
      (instance) => normalizePathForId(instance.lexicalPath, snapshot.os) === key,
    )
  );
}

function kindRefusals(
  kind: OperationKind,
  instance: SkillInstanceDto,
  isLink: boolean,
  isBrokenLink: boolean,
): string[] {
  const refusals: string[] = [];
  if (kind === "remove-broken-symlink" && isLink && !isBrokenLink) {
    refusals.push("the link is not broken; use unlink-symlink to remove a working link");
  }
  if (kind === "archive" && !isLink && instance.linkType !== "directory") {
    refusals.push("only a directory or a link can be archived");
  }
  if (isLink && instance.symlinkTarget === null) {
    refusals.push("the link target was not recorded, so the link could not be recreated");
  }
  return refusals;
}

/** Checks that the directory holding the entry is approved, as preflight will. */
function locationRefusals(input: ReadyInput, lexicalPath: string, realPath: string): string[] {
  const { snapshot, boundaries } = input;
  const p = pathModuleFor(snapshot.os);
  const lexicalBoundaries = boundaries?.lexical ?? [
    snapshot.homeDir,
    ...snapshot.projects.map((project) => project.path),
    ...snapshot.roots.filter((root) => root.scope === "custom").map((root) => root.path),
  ];
  const isApproved = (candidates: readonly string[], entryPath: string): boolean =>
    p.isAbsolute(entryPath) &&
    candidates.some((boundary) => isPathInside(boundary, p.dirname(entryPath), snapshot.os));
  // Without a root alias the real location is unknown here and left to preflight.
  const realIsKnown = realPath !== lexicalPath;
  return isApproved(lexicalBoundaries, lexicalPath) &&
    (boundaries === undefined || !realIsKnown || isApproved(boundaries.real, realPath))
    ? []
    : ["the location is outside every approved boundary"];
}

function authorityRefusals(
  input: ReadyInput,
  classification: OwnershipClassification,
  linkType: InstanceLinkType,
  realPath: string,
): string[] {
  const { snapshot, boundaries, kind } = input;
  const homeIndex = boundaries?.lexical.indexOf(snapshot.homeDir) ?? -1;
  return checkOperationAllowed({
    policy: input.policy,
    permission: permissionForOperation(kind),
    targetRealPath: realPath,
    os: snapshot.os,
    homeRealPath: boundaries?.real[homeIndex] ?? snapshot.homeDir,
    classification,
    linkType,
    // Snapshots do not record it. Assumed here because preflight probes it live.
    parentDirWritable: true,
  }).blockers.map((blocker) => describeOperationBlocker(blocker, kind));
}

/** Ownership as the scan saw it; anything an older snapshot omits stays unproven. */
function recordedClassification(
  instance: SkillInstanceDto,
  observations: readonly PlatformObservationDto[],
): OwnershipClassification {
  const recorded: OwnershipClassification = {
    ownership: instance.ownership ?? "unknown",
    writeAuthority: instance.writeAuthority ?? "read-only",
    readOnly: instance.readOnly,
    reasons: instance.readOnlyReasons ?? [],
  };
  return observations.some((entry) => entry.sourceKind === "plugin")
    ? classifyObservationOwnership("plugin", recorded)
    : recorded;
}

/**
 * Replaces what a scan concluded from a marker file with what the catalog says.
 * The evidence of the scan is otherwise kept, and a protected source stays one.
 */
function settleHubManaged(
  input: ReadyInput,
  instance: SkillInstanceDto,
  observations: readonly PlatformObservationDto[],
  recorded: OwnershipClassification,
): OwnershipClassification {
  const { isHubManaged, snapshot } = input;
  if (isHubManaged === undefined || isProtectedOwnership(recorded.ownership)) {
    return recorded;
  }
  const { lexicalPath, resolvedPath, linkType, issues } = instance;
  return classifyOwnership({
    ...approvedRootOf(input, lexicalPath, instance.scope),
    lexicalPath,
    resolvedPath,
    linkType,
    sourceKinds: observations.map((entry) => entry.sourceKind),
    issues,
    os: snapshot.os,
    fsWritable:
      recorded.writeAuthority === "writable"
        ? true
        : recorded.reasons.includes(OWNERSHIP_REASON.filesystemReadOnly)
          ? false
          : null,
    hasHubManagedMarker:
      recorded.ownership === "hub-managed" ||
      recorded.reasons.includes(OWNERSHIP_REASON.fakeOrUntrackedHubMarker),
    hubManagedVerified: resolvedPath !== null && isHubManaged(resolvedPath),
  });
}

/** Judges a location by the same approvals as preflight; a plugin root stays one. */
function approvedRootOf(
  input: ReadyInput,
  lexicalPath: string,
  recordedScope: SkillScope | undefined,
): Pick<OwnershipInput, "scope" | "approvedRootPath" | "approvedRootRealPath"> {
  const { snapshot, boundaries } = input;
  if (recordedScope === "plugin") {
    return { scope: "plugin" };
  }
  return findDeepestApprovedRoot(lexicalPath, {
    projects: input.projects ?? snapshot.projects,
    approvedRoots: input.approvedRoots ?? snapshot.roots.filter((root) => root.scope === "custom"),
    boundaries,
    os: snapshot.os,
  });
}

/**
 * Ownership of a broken link's own entry. Findings about its target (escaped,
 * unreadable) must not block the cleanup, while a managed link stays managed.
 */
function classifyBrokenLink(
  input: ReadyInput,
  instance: SkillInstanceDto,
  observations: readonly PlatformObservationDto[],
): OwnershipClassification {
  const recorded = recordedClassification(instance, observations);
  if (isProtectedOwnership(recorded.ownership)) {
    return recorded;
  }
  return classifyOwnership({
    ...approvedRootOf(input, instance.lexicalPath, instance.scope),
    lexicalPath: instance.lexicalPath,
    resolvedPath: null,
    linkType: instance.linkType,
    sourceKinds: observations.map((entry) => entry.sourceKind),
    issues: [],
    os: input.snapshot.os,
    fsWritable: null,
    // A link without a target has nothing the catalog could have a record of.
    ...(input.isHubManaged === undefined ? {} : { hubManagedVerified: false }),
  });
}

function hasIssue(instance: SkillInstanceDto, code: SkillIssueCode): boolean {
  return instance.issues.some((issue) => issue.code === code);
}

/** All records of the given roots; one id can appear once per scope. */
function rootsById(snapshot: ScanSnapshot, rootIds: readonly string[]): SnapshotRootDto[] {
  return snapshot.roots.filter((root) => rootIds.includes(root.rootId));
}

function sharedRootPlatforms(snapshot: ScanSnapshot, rootIds: readonly string[]): string[] {
  return unique(
    rootsById(snapshot, rootIds)
      .filter((root) => root.platformIds.length > 1)
      .flatMap((root) => root.platformIds),
  ).sort();
}

/**
 * Where the entry itself sits once its scan root is resolved. For a link this
 * is the link's own place, which is what grants must cover, not its target.
 */
function realLocationOf(
  snapshot: ScanSnapshot,
  rootId: string | null,
  lexicalPath: string,
): string {
  const p = pathModuleFor(snapshot.os);
  const root = rootsById(snapshot, rootId === null ? [] : [rootId]).find(
    (entry) => entry.realPath !== null && isPathInside(entry.path, lexicalPath, snapshot.os),
  );
  return root === undefined || root.realPath === null
    ? lexicalPath
    : p.join(root.realPath, p.relative(root.path, lexicalPath));
}

function isStrictlyInside(base: string, target: string, os: SupportedOs): boolean {
  return (
    pathModuleFor(os).isAbsolute(target) &&
    isPathInside(base, target, os) &&
    !isPathInside(target, base, os)
  );
}

function isHighImpact(
  impact: DependencyImpact,
  sharedPlatformIds: readonly string[],
  selectedIds: ReadonlySet<string>,
): boolean {
  return (
    sharedPlatformIds.length > 0 || impact.dependentInstanceIds.some((id) => !selectedIds.has(id))
  );
}

function impactWarnings(impact: DependencyImpact, sharedPlatformIds: readonly string[]): string[] {
  const warnings: string[] = [];
  if (impact.dependentPaths.length > 0) {
    warnings.push(`Other installations depend on this entry: ${impact.dependentPaths.join(", ")}`);
  }
  if (sharedPlatformIds.length > 0) {
    warnings.push(sharedRootWarning(sharedPlatformIds));
  }
  if (impact.unknownExternalDependents) {
    warnings.push(
      "Some roots or link targets could not be scanned, so unknown links to this target may exist.",
    );
  }
  return warnings;
}

function sharedRootWarning(platformIds: readonly string[]): string {
  return `The root is shared by several platforms: ${platformIds.join(", ")}`;
}

/** Keeps the final name, suffix included, well under the usual 255-byte limit. */
const MAX_SEGMENT_CHARS = 48;

/**
 * One portable directory name from untrusted metadata: skill names come from
 * frontmatter, so ".." or a Windows device name must not survive.
 */
function safeSegment(value: string, fallback: string): string {
  const cleaned = value.normalize("NFKC").replace(/[^\p{L}\p{N}._-]+/gu, "-");
  const segment = [...cleaned]
    .slice(0, MAX_SEGMENT_CHARS)
    .join("")
    .replace(/^[-.]+|[-.]+$/g, "");
  return checkSafeRelativePath(segment, "win32").allowed ? segment : fallback;
}

/** `<archive>/<skill>/<snapshot>/<basename>-<id>-<nonce>`; the nonce avoids reuse. */
function archivePathFor(input: ReadyInput, skillName: string, instance: SkillInstanceDto): string {
  const { snapshot } = input;
  const p = pathModuleFor(snapshot.os);
  const name = safeSegment(p.basename(instance.lexicalPath), "instance");
  const shortId = safeSegment(instance.id.slice(0, 8), "id");
  return p.join(
    input.archiveDir,
    safeSegment(skillName, "skill"),
    safeSegment(snapshot.scanId, "snapshot"),
    `${name}-${shortId}-${randomBytes(4).toString("hex")}`,
  );
}

/** Asks the catalog up front, because planning from a snapshot is synchronous. */
async function resolveHubManaged(
  input: PlanWithCatalogInput,
): Promise<((realPath: string) => boolean) | undefined> {
  const { snapshot, os, lookupInstallationByRealPath: lookup } = input;
  if (lookup === undefined) {
    return undefined;
  }
  const keyOf = (realPath: string) => normalizePathForId(realPath, os);
  const selectedIds = new Set(input.selectedInstanceIds ?? []);
  const record = input.journalRecords?.find(
    (entry) => entry.operationId === input.restoreOperationId,
  );
  const realPaths =
    snapshot === null
      ? []
      : input.kind === "restore"
        ? (record?.backupMappings ?? []).map((mapping) => {
            const original = record?.items.find((item) => item.itemId === mapping.itemId);
            return realLocationOf(snapshot, original?.target.rootId ?? null, mapping.sourcePath);
          })
        : snapshot.instances
            .filter((instance) => selectedIds.has(instance.id))
            .flatMap(({ resolvedPath }) => (resolvedPath === null ? [] : [resolvedPath]));
  const managed = new Set<string>();
  for (const realPath of unique(realPaths)) {
    if ((await lookup(realPath)) !== null) {
      managed.add(keyOf(realPath));
    }
  }
  return (realPath) => managed.has(keyOf(realPath));
}

/** What a managed request comes down to, before the disk has been looked at. */
interface ManagedProposal {
  item: OperationItemPlan;
  highRisk: boolean;
}

/** A string is the one reason why there is nothing to propose. */
type Proposed = ManagedProposal | string;

async function draftManaged(
  input: PlanWithCatalogInput,
  kind: ManagedOperationKind,
  planId: string,
): Promise<PlanDraft> {
  const { catalog } = input;
  if (catalog === undefined) {
    return emptyDraft(NO_CATALOG);
  }
  let proposed: Proposed;
  try {
    const { initialized, suspended, suspendReason } = await catalog.getHealth();
    if (suspended) {
      return emptyDraft(`The skill catalog is suspended: ${suspendReason ?? "unknown reason"}`);
    }
    if (!initialized) {
      return emptyDraft("The skill catalog is empty; import a skill first.");
    }
    proposed =
      kind === "deploy-managed"
        ? await proposeDeploy(input, catalog)
        : await proposeUpdate(input, catalog, planId);
  } catch (error) {
    if (!isCatalogError(error)) {
      throw error;
    }
    return emptyDraft(`The skill catalog refused the request: ${error.message}`);
  }
  if (typeof proposed === "string") {
    return emptyDraft(proposed);
  }

  const { item, highRisk } = proposed;
  const { refusals, classification } = await input.checkLive(item);
  if (classification !== null) {
    item.target.ownership = classification.ownership;
    item.target.writeAuthority = classification.writeAuthority;
  }
  if (kind === "update-managed" && refusals.length === 0) {
    // Only now the place is known to be approved, and may be looked into.
    item.warnings.push(...(await runtimeDirWarnings(item.target.lexicalPath)));
  }
  return {
    items: [item],
    blockers: refusals.map((refusal) => `${item.target.lexicalPath}: ${refusal}`),
    warnings: [],
    highRisk,
  };
}

/** An update replaces the whole directory, so what the skill created in it goes too. */
async function runtimeDirWarnings(lexicalPath: string): Promise<string[]> {
  // Loaded on demand: it brings SQLite along, which no other operation needs.
  const { findRuntimeDirs } = await import("../catalog/drift.js");
  const found = await findRuntimeDirs(lexicalPath);
  return found.length === 0
    ? []
    : [
        "Local runtime directories will move into the archive with the old copy and " +
          `need recreating after the update: ${found.join(", ")}`,
      ];
}

/** The revision with the skill it belongs to. Rejects when the catalog has none. */
async function readRevision(
  catalog: CatalogReader,
  revisionId: string,
): Promise<{ revision: CatalogRevisionDto; detail: CatalogSkillDetailDto }> {
  const { revision } = await catalog.getRevisionDetail(revisionId);
  return { revision, detail: await catalog.getSkillDetail(revision.skillId) };
}

async function proposeDeploy(
  input: PlanWithCatalogInput,
  catalog: CatalogReader,
): Promise<Proposed> {
  const { deploy: request, os } = input;
  if (request === undefined) {
    return "A skill, one of its revisions, a target root and a relative path are needed.";
  }
  const { revision, detail } = await readRevision(catalog, request.revisionId);
  if (revision.skillId !== request.skillId) {
    return `Revision ${request.revisionId} does not belong to skill ${request.skillId}.`;
  }
  const { relativePath, writeMarker = false } = request;
  const reason = unsafeTargetReason(relativePath);
  if (reason !== null) {
    return `The target path is not safe (${reason}): ${JSON.stringify(relativePath)}`;
  }
  const base = findTargetRoot(input, request.targetRootId);
  if (base === null) {
    return `Unknown target root: ${request.targetRootId}`;
  }

  const p = pathModuleFor(os);
  const lexicalPath = p.join(base.path, ...relativePath.split("/"));
  // The scan root around the place says more than the root that was named.
  const root = deepestRootAround(input.snapshot, p.dirname(lexicalPath), os);
  const observing = root?.platformIds ?? [];
  const sharedPlatformIds = observing.length > 1 ? [...observing].sort() : [];
  const rootId = root?.rootId ?? request.targetRootId;
  const platformId = request.platformId ?? (observing.length === 1 ? observing[0] : undefined);
  return {
    highRisk: sharedPlatformIds.length > 0,
    item: {
      itemId: newItemId(),
      kind: "deploy-managed",
      target: {
        instanceId: null,
        lexicalPath,
        resolvedPath: null,
        linkType: "directory",
        symlinkTarget: null,
        treeDigest: null,
        skillMdHash: null,
        rootId,
        ownership: "unknown",
        writeAuthority: "read-only",
      },
      destinationPath: lexicalPath,
      backupPath: null,
      affectedInstanceIds: [],
      affectedPlatformIds: unique([
        ...observing,
        ...(platformId === undefined ? [] : [platformId]),
      ]).sort(),
      unknownExternalDependents: false,
      warnings: [
        ...(sharedPlatformIds.length > 0 ? [sharedRootWarning(sharedPlatformIds)] : []),
        ...revisionWarnings(revision, detail),
      ],
      catalogRef: {
        skillId: revision.skillId,
        revisionId: revision.revisionId,
        treeDigest: revision.treeDigest,
        installationId: null,
        writeMarker,
        previousTreeDigest: null,
        rootId,
        platformId: platformId ?? null,
        scope: root?.scope ?? base.scope,
        markerNonce: writeMarker ? newMarkerNonce() : null,
      },
    },
  };
}

async function proposeUpdate(
  input: PlanWithCatalogInput,
  catalog: CatalogReader,
  planId: string,
): Promise<Proposed> {
  const { update: request, snapshot, os } = input;
  if (request === undefined) {
    return "A managed installation and a revision to install are needed.";
  }
  const { revision, detail } = await readRevision(catalog, request.revisionId);
  const installation = detail.installations.find(
    (entry) => entry.installationId === request.installationId,
  );
  if (installation === undefined) {
    return (
      `${request.installationId} is not a managed installation of the skill ` +
      `that revision ${request.revisionId} belongs to.`
    );
  }
  if (installation.installedRevisionId === revision.revisionId) {
    return `Revision ${revision.revisionId} is already installed at ${installation.lexicalPath}.`;
  }

  const p = pathModuleFor(os);
  const { lexicalPath, realPath } = installation;
  const instance = snapshot?.instances.find(
    ({ linkType, resolvedPath }) =>
      linkType === "directory" &&
      resolvedPath !== null &&
      normalizePathForId(resolvedPath, os) === normalizePathForId(realPath, os),
  );
  const impact =
    snapshot === null || instance === undefined
      ? null
      : buildReverseDependencyIndex(snapshot).dependentsOf(instance.id);
  const sharedPlatformIds =
    snapshot === null || instance === undefined
      ? []
      : sharedRootPlatforms(snapshot, [instance.sourceRootId]);
  const installed = detail.revisions.find(
    (entry) => entry.revisionId === installation.installedRevisionId,
  );
  const isOlder =
    installed !== undefined && Date.parse(revision.createdAt) < Date.parse(installed.createdAt);
  const writeMarker = request.writeMarker ?? installation.markerNonce !== null;
  const catalogRef: OperationCatalogRef = {
    skillId: revision.skillId,
    revisionId: revision.revisionId,
    treeDigest: revision.treeDigest,
    installationId: installation.installationId,
    writeMarker,
    previousTreeDigest: installation.installedTreeDigest,
    rootId: installation.rootId,
    platformId: installation.platformId,
    scope: installation.scope,
    markerNonce: writeMarker ? newMarkerNonce() : installation.markerNonce,
    previousRevisionId: installation.installedRevisionId,
    previousMarkerNonce: installation.markerNonce,
  };
  const itemId = newItemId();
  return {
    highRisk: impact !== null && isHighImpact(impact, sharedPlatformIds, new Set()),
    item: {
      itemId,
      kind: "update-managed",
      target: {
        instanceId: instance?.id ?? null,
        lexicalPath,
        resolvedPath: realPath,
        linkType: "directory",
        symlinkTarget: null,
        treeDigest: installation.installedTreeDigest,
        skillMdHash: installed?.skillMdHash ?? null,
        rootId: installation.rootId,
        ownership: "unknown",
        writeAuthority: "read-only",
      },
      destinationPath: lexicalPath,
      backupPath: p.join(
        input.archiveDir,
        planId,
        `${itemId}-${safeSegment(detail.skill.slug, "skill")}`,
      ),
      affectedInstanceIds: unique([
        ...(instance === undefined ? [] : [instance.id]),
        ...(impact?.dependentInstanceIds ?? []),
      ]).sort(),
      affectedPlatformIds: unique([
        ...(impact?.allPlatformIds ?? []),
        ...(installation.platformId === null ? [] : [installation.platformId]),
      ]).sort(),
      unknownExternalDependents: impact?.unknownExternalDependents ?? false,
      warnings: [
        ...(impact === null ? [] : impactWarnings(impact, sharedPlatformIds)),
        ...(isOlder ? ["The revision is older than the one that is installed."] : []),
        ...revisionWarnings(revision, detail),
      ],
      catalogRef,
    },
  };
}

function newMarkerNonce(): string {
  return randomBytes(24).toString("hex");
}

/**
 * Null when a caller's relative path may be joined onto a root. `\` separates
 * names on Windows only, so it is refused everywhere rather than read two ways.
 */
function unsafeTargetReason(relativePath: string): string | null {
  if (relativePath.includes("\\")) {
    return "backslash";
  }
  const check = checkSafeRelativePath(relativePath, "win32");
  return check.allowed ? null : check.reason;
}

interface TargetRoot {
  path: string;
  scope: OperationCatalogRef["scope"];
}

/** Looks an id up among the live approvals first and the scanned roots last. */
function findTargetRoot(input: PlanWithCatalogInput, targetRootId: string): TargetRoot | null {
  const { os, snapshot } = input;
  if (targetRootId === HOME_TARGET_ROOT_ID) {
    return { path: input.homeDir, scope: "global" };
  }
  const project = input.projects.find(({ id }) => id === targetRootId);
  if (project !== undefined) {
    return { path: project.path, scope: "project" };
  }
  const approved = input.approvedRoots.find(
    ({ id, path, realPath }) =>
      id === targetRootId || rootIdFor(realPath ?? path, os) === targetRootId,
  );
  if (approved !== undefined) {
    return { path: approved.path, scope: "custom" };
  }
  // Only a pointer: whether the place is approved is decided on live data.
  return snapshot?.roots.find(({ rootId }) => rootId === targetRootId) ?? null;
}

function deepestRootAround(
  snapshot: ScanSnapshot | null,
  dirPath: string,
  os: SupportedOs,
): SnapshotRootDto | undefined {
  return snapshot?.roots
    .filter((root) =>
      [root.path, root.realPath ?? root.path].some((base) => isPathInside(base, dirPath, os)),
    )
    .sort((left, right) => right.path.length - left.path.length)[0];
}

function revisionWarnings(revision: CatalogRevisionDto, detail: CatalogSkillDetailDto): string[] {
  const source = detail.sources.find(({ sourceId }) => sourceId === revision.sourceId);
  return [
    ...(source?.trustState === "quarantined"
      ? ["The revision comes from a quarantined source that nobody has reviewed yet."]
      : []),
    ...(revision.hasScripts ? ["The package contains scripts."] : []),
    ...(revision.hasHooks
      ? ["The package contains hooks, which may run without being asked to."]
      : []),
    ...(revision.hasMcpConfig
      ? ["The package contains MCP configuration, which may start external servers."]
      : []),
  ];
}
