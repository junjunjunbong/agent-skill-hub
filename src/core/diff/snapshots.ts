import { collectProblems } from "../health/problems.js";
import { recordedTreeDigest } from "../identity/tree-digest.js";
import type {
  DiffInstanceRefDto,
  LinkChangeDto,
  ModifiedField,
  ModifiedInstanceDto,
  MovedInstanceDto,
  PlatformVisibilityChangeDto,
  ScanHistoryItemDto,
  SnapshotDiffDto,
} from "../../shared/contracts/changes.js";
import type { HealthProblemDto } from "../../shared/contracts/problems.js";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";
import type { SkillInstanceDto, SkillVariantDto } from "../../shared/contracts/skills.js";

function comparePath(left: DiffInstanceRefDto, right: DiffInstanceRefDto): number {
  return left.path.localeCompare(right.path) || left.id.localeCompare(right.id);
}

export function historyItem(
  snapshot: ScanSnapshot,
  currentScanId: string | null,
): ScanHistoryItemDto {
  return {
    scanId: snapshot.scanId,
    generatedAt: snapshot.generatedAt,
    isCurrent: snapshot.scanId === currentScanId,
    stats: snapshot.stats,
  };
}

function projectInstances(snapshot: ScanSnapshot): Map<string, DiffInstanceRefDto> {
  const variants = new Map(snapshot.variants.map((variant) => [variant.id, variant]));
  const platforms = new Map<string, Set<string>>();
  for (const observation of snapshot.observations) {
    const current = platforms.get(observation.instanceId);
    if (current === undefined) {
      platforms.set(observation.instanceId, new Set([observation.platformId]));
    } else {
      current.add(observation.platformId);
    }
  }

  return new Map(
    snapshot.instances.map((instance) => {
      const variant = variants.get(instance.variantId);
      return [
        instance.id,
        {
          id: instance.id,
          variantId: instance.variantId,
          groupId: variant?.groupId ?? "",
          name: variant?.name ?? instance.lexicalPath.split(/[\\/]/).at(-1) ?? instance.lexicalPath,
          path: instance.lexicalPath,
          resolvedPath: instance.resolvedPath,
          scope: instance.scope,
          linkType: instance.linkType,
          platformIds: [...(platforms.get(instance.id) ?? [])].sort(),
        },
      ];
    }),
  );
}

type RecordedDigest = ReturnType<typeof recordedTreeDigest>;

/**
 * What two digest records say about the content, or null when they cannot
 * tell. A package that gains or loses its verified status did change, e.g. by
 * an internal symlink the file listing ignores. A side without any record
 * (v0.3.0 snapshots, fast scans) proves nothing either way.
 */
function digestsDiffer(before: RecordedDigest, after: RecordedDigest): boolean | null {
  if (before === undefined || after === undefined || (before === null && after === null)) {
    return null;
  }
  return before !== after;
}

/**
 * The digest records settle the question where they can; otherwise the scan
 * metadata decides, so an unverifiable package still surfaces its changes.
 */
function filesChanged(
  beforeInstance: SkillInstanceDto,
  afterInstance: SkillInstanceDto,
  beforeVariant: SkillVariantDto | undefined,
  afterVariant: SkillVariantDto | undefined,
): boolean {
  const differ = digestsDiffer(
    recordedTreeDigest(beforeVariant, beforeInstance),
    recordedTreeDigest(afterVariant, afterInstance),
  );
  if (differ !== null) {
    return differ;
  }
  return (
    beforeVariant?.manifestHash !== afterVariant?.manifestHash ||
    beforeInstance.modifiedAt !== afterInstance.modifiedAt ||
    beforeInstance.sizeBytes !== afterInstance.sizeBytes ||
    beforeInstance.fileCount !== afterInstance.fileCount ||
    beforeInstance.treeTruncated !== afterInstance.treeTruncated
  );
}

function modifiedFields(
  beforeInstance: SkillInstanceDto,
  afterInstance: SkillInstanceDto,
  beforeVariant: SkillVariantDto | undefined,
  afterVariant: SkillVariantDto | undefined,
): ModifiedField[] {
  const fields: ModifiedField[] = [];
  if (beforeVariant?.skillMdHash !== afterVariant?.skillMdHash) {
    fields.push("skill-md");
  }
  if (filesChanged(beforeInstance, afterInstance, beforeVariant, afterVariant)) {
    fields.push("files");
  }
  if (
    beforeVariant?.groupId !== afterVariant?.groupId ||
    beforeVariant?.name !== afterVariant?.name
  ) {
    fields.push("identity");
  }
  if (
    beforeInstance.linkType !== afterInstance.linkType ||
    beforeInstance.symlinkTarget !== afterInstance.symlinkTarget ||
    beforeInstance.resolvedPath !== afterInstance.resolvedPath
  ) {
    fields.push("link");
  }
  if (
    beforeInstance.scope !== afterInstance.scope ||
    beforeInstance.projectId !== afterInstance.projectId
  ) {
    fields.push("scope");
  }
  if (beforeInstance.readOnly !== afterInstance.readOnly) {
    fields.push("permissions");
  }
  return fields;
}

function takeExactMoves(
  removed: Map<string, DiffInstanceRefDto>,
  added: Map<string, DiffInstanceRefDto>,
  isExactContent: (before: DiffInstanceRefDto, after: DiffInstanceRefDto) => boolean,
): MovedInstanceDto[] {
  const oldByVariant = new Map<string, DiffInstanceRefDto[]>();
  const newByVariant = new Map<string, DiffInstanceRefDto[]>();
  for (const value of removed.values()) {
    const list = oldByVariant.get(value.variantId) ?? [];
    list.push(value);
    oldByVariant.set(value.variantId, list);
  }
  for (const value of added.values()) {
    const list = newByVariant.get(value.variantId) ?? [];
    list.push(value);
    newByVariant.set(value.variantId, list);
  }

  const moved: MovedInstanceDto[] = [];
  for (const variantId of [...oldByVariant.keys()].sort()) {
    const oldValues = oldByVariant.get(variantId)?.sort(comparePath) ?? [];
    const newValues = newByVariant.get(variantId)?.sort(comparePath) ?? [];
    // Identical copies are common in skill libraries. Only call this a move
    // when the content match is one-to-one; otherwise the pairing is guesswork.
    if (oldValues.length !== 1 || newValues.length !== 1) {
      continue;
    }
    const before = oldValues[0];
    const after = newValues[0];
    if (before === undefined || after === undefined) {
      continue;
    }
    // Sharing a variant id only means sharing the fast fingerprint. Pairs that
    // fail the content check stay available to the medium-confidence estimate.
    if (!isExactContent(before, after)) {
      continue;
    }
    removed.delete(before.id);
    added.delete(after.id);
    moved.push({ before, after, confidence: "high", contentModified: false });
  }
  return moved;
}

function takeUniqueGroupMoves(
  removed: Map<string, DiffInstanceRefDto>,
  added: Map<string, DiffInstanceRefDto>,
  isContentModified: (before: DiffInstanceRefDto, after: DiffInstanceRefDto) => boolean,
): MovedInstanceDto[] {
  const oldByGroup = new Map<string, DiffInstanceRefDto[]>();
  const newByGroup = new Map<string, DiffInstanceRefDto[]>();
  for (const value of removed.values()) {
    const list = oldByGroup.get(value.groupId) ?? [];
    list.push(value);
    oldByGroup.set(value.groupId, list);
  }
  for (const value of added.values()) {
    const list = newByGroup.get(value.groupId) ?? [];
    list.push(value);
    newByGroup.set(value.groupId, list);
  }

  const moved: MovedInstanceDto[] = [];
  for (const groupId of [...oldByGroup.keys()].sort()) {
    const oldValues = oldByGroup.get(groupId) ?? [];
    const newValues = newByGroup.get(groupId) ?? [];
    // A one-to-one same-name replacement is a useful but deliberately
    // conservative move estimate. Ambiguous duplicate sets stay add/remove.
    if (groupId === "" || oldValues.length !== 1 || newValues.length !== 1) {
      continue;
    }
    const before = oldValues[0];
    const after = newValues[0];
    if (before === undefined || after === undefined) {
      continue;
    }
    removed.delete(before.id);
    added.delete(after.id);
    moved.push({
      before,
      after,
      confidence: "medium",
      contentModified: isContentModified(before, after),
    });
  }
  return moved;
}

function isLink(value: DiffInstanceRefDto): boolean {
  return value.linkType === "symlink" || value.linkType === "junction";
}

function linkChanges(
  before: ScanSnapshot,
  after: ScanSnapshot,
  beforeRefs: Map<string, DiffInstanceRefDto>,
  afterRefs: Map<string, DiffInstanceRefDto>,
): { linksAdded: LinkChangeDto[]; linksRemoved: LinkChangeDto[] } {
  const beforeInstances = new Map(before.instances.map((instance) => [instance.id, instance]));
  const afterInstances = new Map(after.instances.map((instance) => [instance.id, instance]));
  const linksAdded: LinkChangeDto[] = [];
  const linksRemoved: LinkChangeDto[] = [];

  for (const [id, ref] of afterRefs) {
    const oldRef = beforeRefs.get(id);
    const oldTarget = beforeInstances.get(id)?.symlinkTarget ?? null;
    const newTarget = afterInstances.get(id)?.symlinkTarget ?? null;
    if (isLink(ref) && (!oldRef || !isLink(oldRef) || oldTarget !== newTarget)) {
      linksAdded.push({ instance: ref, target: newTarget });
    }
  }
  for (const [id, ref] of beforeRefs) {
    const newRef = afterRefs.get(id);
    const oldTarget = beforeInstances.get(id)?.symlinkTarget ?? null;
    const newTarget = afterInstances.get(id)?.symlinkTarget ?? null;
    if (isLink(ref) && (!newRef || !isLink(newRef) || oldTarget !== newTarget)) {
      linksRemoved.push({ instance: ref, target: oldTarget });
    }
  }
  linksAdded.sort((left, right) => comparePath(left.instance, right.instance));
  linksRemoved.sort((left, right) => comparePath(left.instance, right.instance));
  return { linksAdded, linksRemoved };
}

function changedProblems(
  before: ScanSnapshot,
  after: ScanSnapshot,
  moved: MovedInstanceDto[],
): { newProblems: HealthProblemDto[]; resolvedProblems: HealthProblemDto[] } {
  const movedTargets = new Map(moved.map((entry) => [entry.before.id, entry.after.id]));
  const comparisonKey = (problem: HealthProblemDto, mapMovedTarget: boolean): string => {
    const targetId =
      mapMovedTarget && problem.target.kind === "instance"
        ? (movedTargets.get(problem.target.id) ?? problem.target.id)
        : problem.target.id;
    const occurrence = problem.ruleId ?? `${problem.code}:${problem.message}`;
    return `${problem.target.kind}:${targetId}:${occurrence}`;
  };
  const oldProblems = new Map(
    collectProblems(before).map((problem) => [comparisonKey(problem, true), problem]),
  );
  const newProblems = new Map(
    collectProblems(after).map((problem) => [comparisonKey(problem, false), problem]),
  );
  return {
    newProblems: [...newProblems]
      .filter(([key]) => !oldProblems.has(key))
      .map(([, value]) => value),
    resolvedProblems: [...oldProblems]
      .filter(([key]) => !newProblems.has(key))
      .map(([, value]) => value),
  };
}

function visibilityChanges(
  beforeRefs: Map<string, DiffInstanceRefDto>,
  afterRefs: Map<string, DiffInstanceRefDto>,
  moved: MovedInstanceDto[],
): PlatformVisibilityChangeDto[] {
  const pairs: Array<[DiffInstanceRefDto | null, DiffInstanceRefDto | null]> = [];
  const movedOld = new Set(moved.map((entry) => entry.before.id));
  const movedNew = new Set(moved.map((entry) => entry.after.id));
  for (const entry of moved) {
    pairs.push([entry.before, entry.after]);
  }
  for (const [id, before] of beforeRefs) {
    if (!movedOld.has(id)) {
      pairs.push([before, afterRefs.get(id) ?? null]);
    }
  }
  for (const [id, after] of afterRefs) {
    if (!beforeRefs.has(id) && !movedNew.has(id)) {
      pairs.push([null, after]);
    }
  }

  const changes: PlatformVisibilityChangeDto[] = [];
  for (const [before, after] of pairs) {
    const oldSet = new Set(before?.platformIds ?? []);
    const newSet = new Set(after?.platformIds ?? []);
    for (const platformId of [...newSet].sort()) {
      if (!oldSet.has(platformId)) {
        changes.push({ platformId, visible: true, before, after });
      }
    }
    for (const platformId of [...oldSet].sort()) {
      if (!newSet.has(platformId)) {
        changes.push({ platformId, visible: false, before, after });
      }
    }
  }
  return changes.sort((left, right) => {
    const leftPath = left.after?.path ?? left.before?.path ?? "";
    const rightPath = right.after?.path ?? right.before?.path ?? "";
    return leftPath.localeCompare(rightPath) || left.platformId.localeCompare(right.platformId);
  });
}

/** Computes every Phase 4 change category from `before` to `after`. */
export function diffSnapshots(
  before: ScanSnapshot,
  after: ScanSnapshot,
  currentScanId: string | null = null,
): SnapshotDiffDto {
  const beforeRefs = projectInstances(before);
  const afterRefs = projectInstances(after);
  const beforeInstances = new Map(before.instances.map((instance) => [instance.id, instance]));
  const afterInstances = new Map(after.instances.map((instance) => [instance.id, instance]));
  const beforeVariants = new Map(before.variants.map((variant) => [variant.id, variant]));
  const afterVariants = new Map(after.variants.map((variant) => [variant.id, variant]));

  const modified: ModifiedInstanceDto[] = [];
  for (const [id, beforeRef] of beforeRefs) {
    const afterRef = afterRefs.get(id);
    const beforeInstance = beforeInstances.get(id);
    const afterInstance = afterInstances.get(id);
    if (!afterRef || !beforeInstance || !afterInstance) {
      continue;
    }
    const fields = modifiedFields(
      beforeInstance,
      afterInstance,
      beforeVariants.get(beforeInstance.variantId),
      afterVariants.get(afterInstance.variantId),
    );
    if (fields.length > 0) {
      modified.push({ before: beforeRef, after: afterRef, fields });
    }
  }

  const digestBefore = (ref: DiffInstanceRefDto): RecordedDigest =>
    recordedTreeDigest(beforeVariants.get(ref.variantId), beforeInstances.get(ref.id));
  const digestAfter = (ref: DiffInstanceRefDto): RecordedDigest =>
    recordedTreeDigest(afterVariants.get(ref.variantId), afterInstances.get(ref.id));

  const isExactContent = (beforeRef: DiffInstanceRefDto, afterRef: DiffInstanceRefDto): boolean => {
    const beforeDigest = digestBefore(beforeRef);
    const afterDigest = digestAfter(afterRef);
    // Neither side ever recorded a digest: keep the v0.3.0 variant-id semantics.
    if (beforeDigest === undefined && afterDigest === undefined) {
      return true;
    }
    return typeof beforeDigest === "string" && beforeDigest === afterDigest;
  };
  // Unverified content keeps a move at medium confidence, but only an actual
  // difference may be reported as a modification.
  const isContentModified = (
    beforeRef: DiffInstanceRefDto,
    afterRef: DiffInstanceRefDto,
  ): boolean =>
    digestsDiffer(digestBefore(beforeRef), digestAfter(afterRef)) ??
    beforeRef.variantId !== afterRef.variantId;

  const removedCandidates = new Map([...beforeRefs].filter(([id]) => !afterRefs.has(id)));
  const addedCandidates = new Map([...afterRefs].filter(([id]) => !beforeRefs.has(id)));
  const moved = [
    ...takeExactMoves(removedCandidates, addedCandidates, isExactContent),
    ...takeUniqueGroupMoves(removedCandidates, addedCandidates, isContentModified),
  ].sort((left, right) => comparePath(left.before, right.before));
  const added = [...addedCandidates.values()].sort(comparePath);
  const removed = [...removedCandidates.values()].sort(comparePath);
  modified.sort((left, right) => comparePath(left.after, right.after));

  const { linksAdded, linksRemoved } = linkChanges(before, after, beforeRefs, afterRefs);
  const { newProblems, resolvedProblems } = changedProblems(before, after, moved);
  const platformVisibilityChanges = visibilityChanges(beforeRefs, afterRefs, moved);

  const counts = {
    added: added.length,
    removed: removed.length,
    modified: modified.length,
    moved: moved.length,
    linksAdded: linksAdded.length,
    linksRemoved: linksRemoved.length,
    newProblems: newProblems.length,
    resolvedProblems: resolvedProblems.length,
    platformVisibilityChanges: platformVisibilityChanges.length,
  };

  return {
    base: historyItem(before, currentScanId),
    target: historyItem(after, currentScanId),
    summary: {
      total: Object.values(counts).reduce((sum, count) => sum + count, 0),
      ...counts,
    },
    added,
    removed,
    modified,
    moved,
    linksAdded,
    linksRemoved,
    newProblems,
    resolvedProblems,
    platformVisibilityChanges,
  };
}
