import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ProjectDto,
  ScanSnapshot,
  ScanStatsDto,
  SnapshotRootDto,
} from "../../shared/contracts/scans.js";
import type { RootPathStatus } from "../../shared/contracts/platforms.js";
import type {
  ObservationSourceKind,
  SkillInstanceDto,
  SkillIssue,
} from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import { evaluateHealth } from "../health/evaluate.js";
import {
  assembleInventory,
  type AssembledInventory,
  type RootObserver,
  type RootScanInput,
  type ScannedEntry,
} from "../identity/assemble.js";
import { computeTreeDigest, SCAN_DIGEST_EXCLUSIONS } from "../identity/tree-digest.js";
import { normalizePathForId, rootIdFor } from "../paths.js";
import { resolvePlatforms } from "../platform-registry/resolve.js";
import { evaluateRootPath } from "../platform-registry/status.js";
import { classifyObservationOwnership, classifyOwnership } from "../policy/ownership.js";
import type { AppContext } from "../storage/app-context.js";
import type { ApprovedRootRecord } from "../storage/approved-roots.js";
import { resolveLiveApprovedRoot, resolveLiveProject } from "../storage/boundary.js";
import type { ProjectRecord } from "../storage/config-store.js";
import { collectSkillDirTree, type CollectedTree } from "./collect.js";
import { SkillMdBoundaryError, type SkillMdCache, type SkillMdRecord } from "./skill-md-cache.js";
import { walkRoot, type WalkedSkillDir } from "./walk.js";

export interface RunScanOptions {
  context: AppContext;
  platformDefs: readonly PlatformDefinition[];
  projects: readonly ProjectRecord[];
  /** Extra user-approved scan/read roots (Phase 6 §3.3). */
  approvedRoots?: readonly ApprovedRootRecord[];
  cache: SkillMdCache;
  maxDepth?: number;
  /**
   * Hash package contents into `treeDigest` (default true). Turning it off
   * gives a browse-only scan that records nothing about content equality.
   */
  computeDigest?: boolean;
  /**
   * Whether the catalog has a record of the directory at this real path, the
   * sole authority for `hub-managed`. When supplied, a `.hub-managed.json`
   * without such a record is reported as fake or untracked; when omitted, the
   * marker alone decides as it did in Phase 7. Asked once per real path, after
   * everything was walked. A lookup that fails, such as on a suspended catalog,
   * does not abort the scan: a marker is then reported as unverified, neither
   * believed nor called fake. See `createHubManagedLookup`.
   */
  lookupHubManagedVerified?: (realPath: string) => boolean | Promise<boolean>;
  /** Unfinished copies of running operations; see `WalkRootOptions`. */
  ignoredDirNames?: ReadonlySet<string>;
}

/**
 * Answers `lookupHubManagedVerified` for one scan with a single read of the
 * catalog, made when the first question comes in. Create a new one per scan.
 */
export function createHubManagedLookup(
  /** `CatalogService` satisfies it. */
  catalog: { listManagedRealPaths(): Promise<ReadonlySet<string> | null> },
  os: SupportedOs,
): (realPath: string) => Promise<boolean> {
  let managed: Promise<ReadonlySet<string> | null> | undefined;
  return async (realPath) => {
    managed ??= catalog.listManagedRealPaths();
    return (await managed)?.has(normalizePathForId(realPath, os)) ?? false;
  };
}

/**
 * A scan reads every package on the machine, on every change with `--watch`,
 * so one oversized package must not stall it: beyond these limits its content
 * is reported as unverified (`contentComplete: false`).
 */
export const SCAN_DIGEST_MAX_BYTES = 64 * 1024 * 1024;
export const SCAN_DIGEST_MAX_ENTRIES = 10_000;

/** Roots walked concurrently / entries processed concurrently per batch. */
const ROOT_CONCURRENCY = 8;
const ENTRY_CONCURRENCY = 8;

export function newScanId(now: Date): string {
  const compact = now.toISOString().replace(/[-:.]/g, "");
  return `${compact}-${randomBytes(3).toString("hex")}`;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) {
        return;
      }
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      results[index] = await fn(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}

interface PendingRoot {
  rootId: string;
  path: string;
  realPath: string | null;
  scope: "global" | "project" | "custom";
  projectId: string | null;
  platformIds: string[];
  status: RootPathStatus;
  scannable: boolean;
  sourceLabel: string | null;
  /** The project or approved root that authorized this one; null for global roots. */
  approvedBase: ApprovedBase | null;
}

interface ApprovedBase {
  path: string;
  realPath: string | null;
}

function isScannable(status: RootPathStatus): boolean {
  return status === "exists-empty" || status === "exists-with-skills";
}

interface PackageDigest {
  digest: string | null;
  complete: boolean;
  incompleteReasons: string[];
  /** Hash of the package's own SKILL.md bytes, when it was among the files read. */
  skillMdSha256: string | null;
}

/**
 * Digests each package once per scan, however many platform folders link to
 * it. Per-file entries are dropped right away; only the results are kept.
 */
function createDigestMemo(
  os: SupportedOs,
  boundaryRealDirs: readonly string[],
): (realPath: string) => Promise<PackageDigest> {
  const digests = new Map<string, Promise<PackageDigest>>();
  return (realPath) => {
    const key = normalizePathForId(realPath, os);
    let pending = digests.get(key);
    if (pending === undefined) {
      pending = computeTreeDigest(realPath, {
        os,
        boundaryRealDirs,
        maxBytes: SCAN_DIGEST_MAX_BYTES,
        maxEntries: SCAN_DIGEST_MAX_ENTRIES,
        ...SCAN_DIGEST_EXCLUSIONS,
      }).then(({ digest, complete, incompleteReasons, entries }) => ({
        digest,
        complete,
        incompleteReasons,
        skillMdSha256: entries.find((entry) => entry.path === "SKILL.md")?.digest ?? null,
      }));
      digests.set(key, pending);
    }
    return pending;
  };
}

function skillMdIssue(error: unknown): SkillIssue {
  return error instanceof SkillMdBoundaryError
    ? {
        code: "external-symlink-target",
        severity: "warning",
        message: "SKILL.md resolves outside every approved root; its content was not read",
      }
    : { code: "unreadable-path", severity: "error", message: "SKILL.md could not be read" };
}

/**
 * Asks about each real path once; the answers are keyed by its normalized form,
 * and null when there was none.
 */
async function lookupHubManaged(
  instances: readonly SkillInstanceDto[],
  lookup: NonNullable<RunScanOptions["lookupHubManagedVerified"]>,
  os: SupportedOs,
): Promise<Map<string, boolean | null>> {
  const realPaths = new Map<string, string>();
  for (const { resolvedPath } of instances) {
    if (resolvedPath !== null) {
      realPaths.set(normalizePathForId(resolvedPath, os), resolvedPath);
    }
  }
  return new Map(
    await mapWithConcurrency(
      [...realPaths],
      ENTRY_CONCURRENCY,
      async ([key, realPath]): Promise<[string, boolean | null]> => {
        try {
          return [key, (await lookup(realPath)) === true];
        } catch {
          return [key, null];
        }
      },
    ),
  );
}

/**
 * Classifies entries again with what the assembler does not know:
 *
 * - The project or approved root they are in. Some look plugin- or system-owned
 *   only because of where the user keeps it, such as `~/dev/plugins/my-app`.
 * - Whether the catalog has a record of them, which overrides any marker file.
 */
function reclassifyWithContext(
  inventory: AssembledInventory,
  approvedBaseOf: (instance: SkillInstanceDto) => ApprovedBase | null,
  walkedByPath: ReadonlyMap<string, WalkedSkillDir>,
  hubManaged: ReadonlyMap<string, boolean | null>,
  os: SupportedOs,
): void {
  for (const instance of inventory.instances) {
    const base = approvedBaseOf(instance);
    const walked = walkedByPath.get(normalizePathForId(instance.lexicalPath, os));
    const hubManagedVerified =
      instance.resolvedPath === null
        ? undefined
        : hubManaged.get(normalizePathForId(instance.resolvedPath, os));
    const isMisplaced = base !== null && instance.writeAuthority === "protected";
    if (walked === undefined || (!isMisplaced && hubManagedVerified === undefined)) {
      continue;
    }
    const observations = inventory.observations.filter(
      (observation) => observation.instanceId === instance.id,
    );
    const classification = classifyOwnership({
      lexicalPath: instance.lexicalPath,
      resolvedPath: instance.resolvedPath,
      scope: instance.scope,
      linkType: instance.linkType,
      sourceKinds: observations.map((observation) => observation.sourceKind),
      issues: instance.issues,
      os,
      fsWritable: walked.fsWritable,
      hasHubManagedMarker: walked.hasHubManagedMarker,
      ...(hubManagedVerified === undefined ? {} : { hubManagedVerified }),
      approvedRootPath: base?.path ?? null,
      approvedRootRealPath: base?.realPath ?? null,
    });
    instance.readOnly = classification.readOnly;
    instance.ownership = classification.ownership;
    instance.writeAuthority = classification.writeAuthority;
    instance.readOnlyReasons = classification.reasons;
    for (const observation of observations) {
      const seen = classifyObservationOwnership(observation.sourceKind, classification);
      observation.readOnly = seen.readOnly;
      observation.ownership = seen.ownership;
    }
  }
}

/** Ids issued by ProjectsManager; anything else records no path to compare with. */
const PROJECT_DIGEST_ID = /^[a-f0-9]{64}$/;

/**
 * Runs one full scan (plan §9.2): resolve global roots from the platform
 * registry, expand project patterns against approved project roots, merge by
 * real path, walk every unique scannable root, parse and hash what was
 * found, and assemble the snapshot. Broken entries become issues; they never
 * abort the scan (Phase 2 exit criteria).
 */
export async function runScan(opts: RunScanOptions): Promise<ScanSnapshot> {
  const { context, cache } = opts;
  const startedAt = new Date();
  const hitsBefore = cache.hits;
  const missesBefore = cache.misses;

  let realHome = context.homeDir;
  try {
    realHome = await fs.realpath(context.homeDir);
  } catch {
    // Unresolvable home: boundary checks fall back to the lexical path.
  }

  // --- 0. Pre-resolve approved extra roots so platform-root symlinks pointing
  // into an approved external directory are recognized as scannable instead of
  // being skipped as `external-symlink`. A root that is missing or now leads
  // somewhere else than the approved directory authorizes nothing. ---
  const liveApprovedRoots = new Map<ApprovedRootRecord, string>();
  for (const record of opts.approvedRoots ?? []) {
    const realPath = await resolveLiveApprovedRoot(record, context.os);
    if (realPath !== null) {
      liveApprovedRoots.set(record, realPath);
    }
  }
  const approvedRealPaths = [...liveApprovedRoots.values()];

  // --- 1. Global roots from the registry's merged scan plan (plan §8.3). ---
  const { scanRoots, platforms } = await resolvePlatforms(opts.platformDefs, {
    homeDir: context.homeDir,
    os: context.os,
    additionalBoundaryDirs: approvedRealPaths,
  });
  const pendingRoots: PendingRoot[] = scanRoots.map((root) => ({
    rootId: root.rootId,
    path: root.path,
    realPath: root.realPath,
    scope: "global",
    projectId: null,
    platformIds: [...root.platformIds].sort(),
    status: root.status,
    scannable: root.scannable,
    sourceLabel: root.sourceLabel,
    approvedBase: null,
  }));

  // --- 2. Project roots: expand every platform's project patterns. ---
  const projects: ProjectDto[] = [];
  const projectRealPaths: string[] = [];
  for (const record of opts.projects) {
    let realPath: string | null;
    let isDirectory = false;
    try {
      isDirectory = (await fs.stat(record.path)).isDirectory();
      realPath = await fs.realpath(record.path);
    } catch {
      realPath = null;
    }
    // A path that leads elsewhere by now is no longer the approved project.
    const repointed =
      isDirectory &&
      PROJECT_DIGEST_ID.test(record.id) &&
      (await resolveLiveProject(record, context.os)) === null;
    const exists = isDirectory && realPath !== null && !repointed;
    projects.push({
      id: record.id,
      path: record.path,
      realPath,
      name: path.basename(record.path),
      addedAt: record.addedAt,
      exists,
    });
    if (!exists || realPath === null) {
      continue;
    }
    projectRealPaths.push(realPath);

    const byCandidate = new Map<string, { path: string; platformIds: Set<string> }>();
    for (const def of opts.platformDefs) {
      if (!def.enabledByDefault) {
        continue;
      }
      for (const pattern of def.projectRootPatterns) {
        const segments = pattern.split("/").filter((segment) => segment.length > 0);
        const candidate = path.join(record.path, ...segments);
        const key = normalizePathForId(candidate, context.os);
        let entry = byCandidate.get(key);
        if (entry === undefined) {
          entry = { path: candidate, platformIds: new Set() };
          byCandidate.set(key, entry);
        }
        entry.platformIds.add(def.id);
      }
    }
    for (const candidate of byCandidate.values()) {
      const evaluation = await evaluateRootPath(candidate.path, {
        homeDir: context.homeDir,
        os: context.os,
        boundaryDir: record.path,
        // Home is readable anyway, so a skills directory linked into it is
        // no more external here than it is for a platform root.
        additionalBoundaryDirs: [realHome, ...approvedRealPaths],
      });
      pendingRoots.push({
        rootId: rootIdFor(evaluation.realPath ?? candidate.path, context.os),
        path: candidate.path,
        realPath: evaluation.realPath,
        scope: "project",
        projectId: record.id,
        platformIds: [...candidate.platformIds].sort(),
        status: evaluation.status,
        scannable: isScannable(evaluation.status),
        sourceLabel: null,
        approvedBase: { path: record.path, realPath },
      });
    }
  }

  // --- 3. Approved extra roots (Phase 6 §3.3): scanned with "custom" scope
  // and no platform observers — platforms that reach their content through
  // symlinks observe it via their own roots. A root whose real path is
  // already a global/project root is skipped so one directory never becomes
  // two scan walks. A root of disabled platforms is not walked, so it must not
  // hide the approval.
  const approvedRootRecords: ApprovedRootRecord[] = [];
  const knownRealKeys = new Set(
    pendingRoots
      .filter((root) => root.status !== "user-disabled")
      .map((root) => normalizePathForId(root.realPath ?? root.path, context.os)),
  );
  for (const record of opts.approvedRoots ?? []) {
    const evaluation = await evaluateRootPath(record.path, {
      homeDir: context.homeDir,
      os: context.os,
      boundaryDir: record.realPath,
    });
    // Repointed since the approval: report it, but do not walk it.
    const status =
      isScannable(evaluation.status) && !liveApprovedRoots.has(record)
        ? "external-symlink"
        : evaluation.status;
    const realKey = normalizePathForId(evaluation.realPath ?? record.path, context.os);
    if (knownRealKeys.has(realKey)) {
      continue;
    }
    knownRealKeys.add(realKey);
    approvedRootRecords.push(record);
    pendingRoots.push({
      rootId: rootIdFor(evaluation.realPath ?? record.path, context.os),
      path: record.path,
      realPath: evaluation.realPath,
      scope: "custom",
      projectId: null,
      platformIds: [],
      status,
      scannable: isScannable(status),
      sourceLabel: "Approved Root",
      approvedBase: { path: record.path, realPath: evaluation.realPath },
    });
  }

  // --- 4. Merge roots sharing a real path (within the same scope). ---
  const mergedByKey = new Map<string, PendingRoot>();
  for (const root of pendingRoots) {
    const key = `${root.scope}\0${normalizePathForId(root.realPath ?? root.path, context.os)}`;
    const existing = mergedByKey.get(key);
    if (existing === undefined) {
      mergedByKey.set(key, root);
    } else {
      existing.platformIds = [...new Set([...existing.platformIds, ...root.platformIds])].sort();
      existing.scannable = existing.scannable || root.scannable;
      existing.sourceLabel = existing.sourceLabel ?? root.sourceLabel;
    }
  }
  const roots = [...mergedByKey.values()];

  // --- 5. Walk every scannable unique root. Approved roots join the symlink
  // boundary so links from platform roots into them are followed (plan §14.2:
  // approve the external target, then it becomes readable). ---
  const boundaries = [realHome, ...projectRealPaths, ...approvedRealPaths];
  const digestOf = opts.computeDigest === false ? null : createDigestMemo(context.os, boundaries);
  const defById = new Map(opts.platformDefs.map((def) => [def.id, def]));

  const walkOutcomes = await mapWithConcurrency(roots, ROOT_CONCURRENCY, async (root) => {
    if (!root.scannable) {
      return { root, entries: [] as ScannedEntry[], rootIssues: [] as SkillIssue[] };
    }
    const walk = await walkRoot(root.path, {
      os: context.os,
      boundaryRealDirs: boundaries,
      ...(opts.maxDepth === undefined ? {} : { maxDepth: opts.maxDepth }),
      ...(opts.ignoredDirNames === undefined ? {} : { ignoredDirNames: opts.ignoredDirNames }),
    });
    const entries = await mapWithConcurrency(
      walk.skillDirs,
      ENTRY_CONCURRENCY,
      async (walked): Promise<ScannedEntry> => {
        const readSkillMd = async (
          verifyContent: boolean,
        ): Promise<{ record: SkillMdRecord | null; issue: SkillIssue | null }> => {
          if (!walked.hasSkillMd || walked.skillMdPath === null) {
            return { record: null, issue: null };
          }
          try {
            const record = await cache.read(walked.skillMdPath, path.basename(walked.lexicalPath), {
              verifyContent,
              boundaryRealDirs: boundaries,
              os: context.os,
            });
            return { record, issue: null };
          } catch (error) {
            return { record: null, issue: skillMdIssue(error) };
          }
        };
        const withIssue = (issue: SkillIssue | null): WalkedSkillDir =>
          issue === null ? walked : { ...walked, issues: [...walked.issues, issue] };

        let skillMd = await readSkillMd(false);
        let effective = withIssue(skillMd.issue);
        const blockingCodes = new Set([
          "broken-symlink",
          "external-symlink-target",
          "unreadable-path",
        ]);
        const collectable = !effective.issues.some((issue) => blockingCodes.has(issue.code));
        let tree: CollectedTree | null = null;
        if (collectable && effective.realPath !== null) {
          try {
            tree = await collectSkillDirTree(effective.lexicalPath);
          } catch {
            tree = null;
          }
          if (tree !== null && digestOf !== null) {
            const content = await digestOf(effective.realPath);
            tree = {
              ...tree,
              treeDigest: content.digest,
              contentComplete: content.complete,
              incompleteReasons: content.incompleteReasons,
            };
            // An in-place edit keeping size and mtime is invisible to the
            // cache, but the digest has just read the actual bytes.
            if (
              skillMd.record !== null &&
              content.skillMdSha256 !== null &&
              content.skillMdSha256 !== skillMd.record.sha256
            ) {
              skillMd = await readSkillMd(true);
              effective = withIssue(skillMd.issue);
              tree = skillMd.record === null ? null : tree;
            }
          }
        }
        return { walked: effective, skillMd: skillMd.record, tree };
      },
    );
    return { root, entries, rootIssues: walk.rootIssues };
  });

  // --- 6. Assemble the identity graph (plan §7). ---
  const generatedAt = new Date().toISOString();
  const rootInputs: RootScanInput[] = walkOutcomes.map(({ root, entries }) => {
    const observers: RootObserver[] = root.platformIds.map((platformId) => {
      const category = defById.get(platformId)?.category;
      const sourceKind: ObservationSourceKind =
        category === "custom"
          ? "custom"
          : root.platformIds.length > 1 || root.sourceLabel !== null
            ? "shared"
            : "native";
      return { platformId, sourceKind };
    });
    return {
      rootId: root.rootId,
      lexicalPath: root.path,
      scope: root.scope,
      projectId: root.projectId,
      observers,
      entries,
    };
  });
  const inventory = assembleInventory(rootInputs, { os: context.os, detectedAt: generatedAt });

  const baseByRoot = new Map(
    roots.map((root) => [`${root.scope}\0${root.rootId}`, root.approvedBase]),
  );
  const walkedByPath = new Map<string, WalkedSkillDir>();
  for (const { walked } of walkOutcomes.flatMap((outcome) => outcome.entries)) {
    const key = normalizePathForId(walked.lexicalPath, context.os);
    if (!walkedByPath.has(key)) {
      walkedByPath.set(key, walked);
    }
  }
  reclassifyWithContext(
    inventory,
    (instance) => baseByRoot.get(`${instance.scope}\0${instance.sourceRootId}`) ?? null,
    walkedByPath,
    opts.lookupHubManagedVerified === undefined
      ? new Map()
      : await lookupHubManaged(inventory.instances, opts.lookupHubManagedVerified, context.os),
    context.os,
  );

  // --- 7. Snapshot roots, stats, result. ---
  const rootDtos: SnapshotRootDto[] = walkOutcomes.map(({ root, rootIssues }) => ({
    rootId: root.rootId,
    path: root.path,
    realPath: root.realPath,
    scope: root.scope,
    projectId: root.projectId,
    platformIds: root.platformIds,
    status: root.status,
    scanned: root.scannable,
    // Counted per rootId, which an unscanned root may share with a scanned one.
    instanceCount: root.scannable ? (inventory.instanceCountByRoot.get(root.rootId) ?? 0) : 0,
    sourceLabel: root.sourceLabel,
    issues: rootIssues,
  }));

  const health = evaluateHealth({
    os: context.os,
    approvedRealDirs: boundaries,
    roots: rootDtos,
    platforms,
    groups: inventory.groups,
    variants: inventory.variants,
    instances: inventory.instances,
    observations: inventory.observations,
  });

  const issueCount =
    health.instances.reduce((sum, instance) => sum + instance.issues.length, 0) +
    health.roots.reduce((sum, root) => sum + root.issues.length, 0);

  const stats: ScanStatsDto = {
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    rootsResolved: roots.length,
    rootsScanned: rootDtos.filter((root) => root.scanned).length,
    groupCount: inventory.groups.length,
    variantCount: inventory.variants.length,
    instanceCount: inventory.instances.length,
    observationCount: inventory.observations.length,
    issueCount,
    hashCacheHits: cache.hits - hitsBefore,
    hashCacheMisses: cache.misses - missesBefore,
  };

  return {
    schemaVersion: 1,
    scanId: newScanId(startedAt),
    generatedAt,
    os: context.os,
    homeDir: context.homeDir,
    projects,
    roots: health.roots,
    groups: inventory.groups,
    variants: health.variants,
    instances: health.instances,
    observations: inventory.observations,
    trees: inventory.trees,
    stats,
  };
}
