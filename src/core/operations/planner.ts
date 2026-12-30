import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  BackupMappingRecord,
  JournalRecord,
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
import {
  buildReverseDependencyIndex,
  type DependencyImpact,
  type ReverseDependencyInput,
} from "../identity/dependencies.js";
import { recordedTreeDigest } from "../identity/tree-digest.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import {
  classifyObservationOwnership,
  classifyOwnership,
  findDeepestApprovedRoot,
  isProtectedOwnership,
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
};

/** The grant a kind of operation needs on the location it changes. */
export function permissionForOperation(kind: OperationKind): OperationPermission {
  return PERMISSION_FOR_KIND[kind];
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
  /** Conditions outside the targets that the user should see with the plan. */
  extraWarnings?: readonly string[];
  now?: Date;
  ttlMs?: number;
  /** Marks a plan made for export; preflight refuses to execute it. */
  dryRunOnly?: boolean;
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
 */
export function planOperation(input: PlanOperationInput): OperationPlan {
  const { snapshot, kind } = input;
  const now = input.now ?? new Date();
  let draft: PlanDraft;
  if (snapshot === null) {
    draft = emptyDraft("No scan snapshot is available; run a scan first.");
  } else {
    const ready = { ...input, snapshot };
    draft = kind === "restore" ? draftRestore(ready) : draftForInstances(ready);
  }

  const plan: Omit<OperationPlan, "planDigest"> = {
    schemaVersion: 1,
    planId: `plan-${randomUUID()}`,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_PLAN_TTL_MS)).toISOString(),
    snapshotId: snapshot?.scanId ?? "",
    os: snapshot?.os ?? toSupportedOs(process.platform),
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
        : recordedClassification(instance, observations);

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
    warnings.push(`The root is shared by several platforms: ${sharedPlatformIds.join(", ")}`);
  }
  if (impact.unknownExternalDependents) {
    warnings.push(
      "Some roots or link targets could not be scanned, so unknown links to this target may exist.",
    );
  }
  return warnings;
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
