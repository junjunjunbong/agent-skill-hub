import path from "node:path";
import type {
  FileTreeEntry,
  ObservationSourceKind,
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillIssue,
  SkillVariantDto,
} from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { normalizePathForId } from "../paths.js";
import { classifyObservationOwnership, classifyOwnership } from "../policy/ownership.js";
import type { CollectedTree } from "../scanner/collect.js";
import type { SkillMdRecord } from "../scanner/skill-md-cache.js";
import type { WalkedSkillDir } from "../scanner/walk.js";
import { normalizeSkillName } from "./normalize.js";

/** One platform that can read a scanned root. */
export interface RootObserver {
  platformId: string;
  sourceKind: ObservationSourceKind;
}

/** Everything the scanner learned about one entry of one root. */
export interface ScannedEntry {
  walked: WalkedSkillDir;
  /** Parsed SKILL.md; null when there was none to read. */
  skillMd: SkillMdRecord | null;
  /** Collected tree; null when the directory was not readable/collectable. */
  tree: CollectedTree | null;
}

/** One scanned root plus its observers, the assembler's input unit. */
export interface RootScanInput {
  rootId: string;
  /** Root path as configured, before symlink resolution (kept on observations). */
  lexicalPath?: string;
  scope: "global" | "project" | "custom";
  projectId: string | null;
  observers: RootObserver[];
  entries: ScannedEntry[];
}

export interface AssembledInventory {
  groups: SkillGroupDto[];
  variants: SkillVariantDto[];
  instances: SkillInstanceDto[];
  observations: PlatformObservationDto[];
  trees: Record<string, FileTreeEntry[]>;
  /** Instance count per rootId (for root summaries). */
  instanceCountByRoot: Map<string, number>;
}

/**
 * One access route: a platform reaching an instance through one root. Scope
 * and lexical path live here, not on the instance or in a per-rootId map:
 * rootId hashes the REAL path, so a global root aliasing a project root has
 * the same rootId and only the route still tells the two apart.
 */
interface ObservationRoute {
  rootId: string;
  scope: "global" | "project";
  rootLexicalPath: string | undefined;
  observer: RootObserver;
}

interface WorkingInstance {
  entry: ScannedEntry;
  scope: "global" | "project" | "custom";
  projectId: string | null;
  sourceRootId: string;
  /** Every (platform, root, scope) route that can reach this instance. */
  routes: Map<string, ObservationRoute>;
  rootIds: Set<string>;
}

function byString<T>(select: (value: T) => string): (a: T, b: T) => number {
  return (a, b) => {
    const left = select(a);
    const right = select(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
}

/**
 * Builds the Group → Variant → Instance → Observation graph (plan §7) from
 * raw per-root scan results, applying the plan §7.6 id rules and the
 * real-path merge that keeps one shared directory from becoming several
 * instances (plan §8.3, Phase 2 exit criteria).
 */
export function assembleInventory(
  roots: readonly RootScanInput[],
  opts: {
    os: SupportedOs;
    detectedAt: string;
    /** Known vendor/plugin/system paths, see OwnershipInput.vendorPathHints. */
    vendorPathHints?: readonly string[];
  },
): AssembledInventory {
  // 1. Deduplicate by lexical path: the same directory reached from two
  //    overlapping roots is one instance observed by both.
  const byLexical = new Map<string, WorkingInstance>();
  for (const root of roots) {
    for (const entry of root.entries) {
      const lexicalKey = normalizePathForId(entry.walked.lexicalPath, opts.os);
      let working = byLexical.get(lexicalKey);
      if (working === undefined) {
        working = {
          entry,
          scope: root.scope,
          projectId: root.projectId,
          sourceRootId: root.rootId,
          routes: new Map(),
          rootIds: new Set(),
        };
        byLexical.set(lexicalKey, working);
      }
      working.rootIds.add(root.rootId);
      // Custom-scope (approved) roots have no observers, so no route is ever
      // built for them; platforms reaching their content do so via their own
      // global/project roots.
      const scope = root.scope === "project" ? "project" : "global";
      for (const observer of root.observers) {
        working.routes.set(`${observer.platformId}\0${root.rootId}\0${scope}`, {
          rootId: root.rootId,
          scope,
          rootLexicalPath: root.lexicalPath,
          observer,
        });
      }
    }
  }

  // 2. Merge real duplicates: plain directories sharing one real path are the
  //    same installation seen through different (aliased) lexical paths.
  //    Symlink entries stay separate — the link itself is an instance a user
  //    may want to unlink (plan §7.3 linkType).
  const byReal = new Map<string, WorkingInstance[]>();
  for (const working of byLexical.values()) {
    const { walked } = working.entry;
    if (walked.linkType !== "directory" || walked.realPath === null) {
      continue;
    }
    const realKey = normalizePathForId(walked.realPath, opts.os);
    const group = byReal.get(realKey);
    if (group === undefined) {
      byReal.set(realKey, [working]);
    } else {
      group.push(working);
    }
  }
  const merged = new Set<WorkingInstance>();
  for (const [realKey, group] of byReal) {
    if (group.length < 2) {
      continue;
    }
    const canonical =
      group.find(
        (working) =>
          normalizePathForId(working.entry.walked.lexicalPath, opts.os) === realKey,
      ) ?? group[0];
    if (canonical === undefined) {
      continue;
    }
    for (const other of group) {
      if (other === canonical) {
        continue;
      }
      for (const [key, route] of other.routes) {
        canonical.routes.set(key, route);
      }
      for (const rootId of other.rootIds) {
        canonical.rootIds.add(rootId);
      }
      merged.add(other);
    }
  }

  const workingInstances = [...byLexical.values()]
    .filter((working) => !merged.has(working))
    .sort(byString((working) => working.entry.walked.lexicalPath));

  // 3. Identity: instances → variants → groups (plan §7.6).
  const instances: SkillInstanceDto[] = [];
  const observations: PlatformObservationDto[] = [];
  const trees: Record<string, FileTreeEntry[]> = {};
  const variantsById = new Map<string, SkillVariantDto>();
  const groupsById = new Map<string, SkillGroupDto>();
  const groupPlatforms = new Map<string, Set<string>>();
  const instanceCountByRoot = new Map<string, number>();

  for (const working of workingInstances) {
    const { walked, skillMd, tree } = working.entry;
    const instanceId = sha256Hex(normalizePathForId(walked.lexicalPath, opts.os));

    const name = skillMd?.name ?? path.basename(walked.lexicalPath);
    const normalizedName = normalizeSkillName(name);
    const groupId = sha256Hex(normalizedName);
    const skillMdHash = skillMd?.sha256 ?? "";
    const manifestHash = tree?.manifestHash ?? "";
    const variantId = sha256Hex(`${groupId}:${skillMdHash}:${manifestHash}`);

    const issues: SkillIssue[] = [
      ...walked.issues,
      ...(skillMd?.issues ?? []),
      ...(tree?.issues ?? []),
    ];

    const routes = [...working.routes.entries()].sort(byString(([key]) => key));
    const classification = classifyOwnership({
      lexicalPath: walked.lexicalPath,
      resolvedPath: walked.realPath,
      scope: working.scope,
      linkType: walked.linkType,
      sourceKinds: routes.map(([, route]) => route.observer.sourceKind),
      issues,
      os: opts.os,
      fsWritable: walked.fsWritable,
      hasHubManagedMarker: walked.hasHubManagedMarker,
      vendorPathHints: opts.vendorPathHints,
    });

    instances.push({
      id: instanceId,
      variantId,
      lexicalPath: walked.lexicalPath,
      resolvedPath: walked.realPath,
      skillMdPath: walked.skillMdPath,
      scope: working.scope,
      linkType: walked.linkType,
      symlinkTarget: walked.symlinkTarget,
      readOnly: classification.readOnly,
      ownership: classification.ownership,
      writeAuthority: classification.writeAuthority,
      readOnlyReasons: classification.reasons,
      ...(tree?.treeDigest === undefined ? {} : { treeDigest: tree.treeDigest }),
      ...(tree?.contentComplete === undefined ? {} : { contentComplete: tree.contentComplete }),
      projectId: working.projectId,
      sourceRootId: working.sourceRootId,
      modifiedAt: tree?.latestModifiedAt ?? null,
      sizeBytes: tree?.totalSizeBytes ?? null,
      fileCount: tree?.fileCount ?? null,
      treeTruncated: tree?.truncated ?? false,
      nestedSkillDirs: tree?.nestedSkillDirs ?? [],
      issues,
    });
    if (tree !== null) {
      trees[instanceId] = tree.entries;
    }
    for (const rootId of working.rootIds) {
      instanceCountByRoot.set(rootId, (instanceCountByRoot.get(rootId) ?? 0) + 1);
    }

    let variant = variantsById.get(variantId);
    if (variant === undefined) {
      variant = {
        id: variantId,
        groupId,
        skillMdHash,
        manifestHash,
        name,
        description: skillMd?.description ?? null,
        frontmatter: skillMd?.frontmatter ?? {},
        rawFrontmatterPreview: skillMd?.rawPreview ?? null,
        instanceIds: [],
        health: { errorCount: 0, warningCount: 0, infoCount: 0 },
      };
      variantsById.set(variantId, variant);
    }
    variant.instanceIds.push(instanceId);
    for (const issue of issues) {
      if (issue.severity === "error") {
        variant.health.errorCount += 1;
      } else if (issue.severity === "warning") {
        variant.health.warningCount += 1;
      } else {
        variant.health.infoCount += 1;
      }
    }

    let group = groupsById.get(groupId);
    if (group === undefined) {
      group = {
        id: groupId,
        normalizedName,
        displayName: name,
        variantIds: [],
        instanceCount: 0,
        platformIds: [],
      };
      groupsById.set(groupId, group);
      groupPlatforms.set(groupId, new Set());
    }
    if (!group.variantIds.includes(variantId)) {
      group.variantIds.push(variantId);
    }
    group.instanceCount += 1;

    const platformSet = groupPlatforms.get(groupId);
    const usedObservationIds = new Set<string>();
    for (const [, route] of routes) {
      const { platformId, sourceKind } = route.observer;
      const idParts = `${platformId}:${instanceId}:${route.rootId}`;
      // Routes are sorted global before project, so a global route always
      // keeps the plan §7.6 id; only a second scope through the same rootId
      // needs a disambiguated one.
      let id = sha256Hex(idParts);
      if (usedObservationIds.has(id)) {
        id = sha256Hex(`${idParts}:${route.scope}`);
      }
      usedObservationIds.add(id);
      const seen = classifyObservationOwnership(sourceKind, classification);
      observations.push({
        id,
        platformId,
        instanceId,
        rootId: route.rootId,
        sourceKind,
        effectiveScope: route.scope,
        readOnly: seen.readOnly,
        ownership: seen.ownership,
        ...(route.rootLexicalPath === undefined ? {} : { rootLexicalPath: route.rootLexicalPath }),
        detectedAt: opts.detectedAt,
      });
      platformSet?.add(platformId);
    }
  }

  const instanceById = new Map(instances.map((instance) => [instance.id, instance]));
  for (const variant of variantsById.values()) {
    const members = variant.instanceIds
      .map((id) => instanceById.get(id))
      .filter((instance): instance is SkillInstanceDto => instance !== undefined);
    const anyRecorded = members.some(
      (member) => member.treeDigest !== undefined || member.contentComplete !== undefined,
    );
    if (!anyRecorded) {
      continue;
    }
    const allComplete =
      members.length > 0 &&
      members.every(
        (member) => member.contentComplete === true && typeof member.treeDigest === "string",
      );
    const uniqueDigests = new Set(members.map((member) => member.treeDigest));
    if (allComplete && uniqueDigests.size === 1) {
      variant.treeDigest = members[0]?.treeDigest ?? null;
      variant.contentComplete = true;
    } else {
      // Incomplete copy or same-variantId content mismatch: never claim one verified digest.
      variant.treeDigest = null;
      variant.contentComplete = false;
    }
  }

  for (const [groupId, platformSet] of groupPlatforms) {
    const group = groupsById.get(groupId);
    if (group !== undefined) {
      group.platformIds = [...platformSet].sort();
    }
  }

  const variants = [...variantsById.values()].sort(byString((v) => `${v.name}\0${v.id}`));
  const groups = [...groupsById.values()].sort(
    byString((g) => `${g.normalizedName}\0${g.id}`),
  );

  return { groups, variants, instances, observations, trees, instanceCountByRoot };
}
