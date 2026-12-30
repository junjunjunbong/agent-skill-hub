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
import type { ObservationSourceKind, SkillIssue } from "../../shared/contracts/skills.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import { evaluateHealth } from "../health/evaluate.js";
import {
  assembleInventory,
  type RootObserver,
  type RootScanInput,
  type ScannedEntry,
} from "../identity/assemble.js";
import { normalizePathForId, rootIdFor } from "../paths.js";
import { resolvePlatforms } from "../platform-registry/resolve.js";
import { evaluateRootPath } from "../platform-registry/status.js";
import type { AppContext } from "../storage/app-context.js";
import type { ApprovedRootRecord } from "../storage/approved-roots.js";
import type { ProjectRecord } from "../storage/config-store.js";
import { collectSkillDirTree } from "./collect.js";
import type { SkillMdCache } from "./skill-md-cache.js";
import { walkRoot, type WalkedSkillDir } from "./walk.js";

export interface RunScanOptions {
  context: AppContext;
  platformDefs: readonly PlatformDefinition[];
  projects: readonly ProjectRecord[];
  /** Extra user-approved scan/read roots (Phase 6 §3.3). */
  approvedRoots?: readonly ApprovedRootRecord[];
  cache: SkillMdCache;
  maxDepth?: number;
}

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
}

function isScannable(status: RootPathStatus): boolean {
  return status === "exists-empty" || status === "exists-with-skills";
}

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
  // being skipped as `external-symlink`. ---
  const approvedRealPaths: string[] = [];
  for (const record of opts.approvedRoots ?? []) {
    try {
      const realPath = await fs.realpath(record.path);
      if ((await fs.stat(realPath)).isDirectory()) {
        approvedRealPaths.push(realPath);
      }
    } catch {
      // A currently-missing approved root authorizes nothing this scan.
    }
  }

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
    const exists = isDirectory && realPath !== null;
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
        additionalBoundaryDirs: approvedRealPaths,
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
      });
    }
  }

  // --- 3. Approved extra roots (Phase 6 §3.3): scanned with "custom" scope
  // and no platform observers — platforms that reach their content through
  // symlinks observe it via their own roots. A root whose real path is
  // already a global/project root is skipped so one directory never becomes
  // two scan walks.
  const approvedRootRecords: ApprovedRootRecord[] = [];
  const knownRealKeys = new Set(
    pendingRoots.map((root) => normalizePathForId(root.realPath ?? root.path, context.os)),
  );
  for (const record of opts.approvedRoots ?? []) {
    const evaluation = await evaluateRootPath(record.path, {
      homeDir: context.homeDir,
      os: context.os,
      boundaryDir: record.path,
    });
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
      status: evaluation.status,
      scannable: isScannable(evaluation.status),
      sourceLabel: "Approved Root",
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
  const defById = new Map(opts.platformDefs.map((def) => [def.id, def]));

  const walkOutcomes = await mapWithConcurrency(roots, ROOT_CONCURRENCY, async (root) => {
    if (!root.scannable) {
      return { root, entries: [] as ScannedEntry[], rootIssues: [] as SkillIssue[] };
    }
    const walk = await walkRoot(root.path, {
      os: context.os,
      boundaryRealDirs: boundaries,
      ...(opts.maxDepth === undefined ? {} : { maxDepth: opts.maxDepth }),
    });
    const entries = await mapWithConcurrency(
      walk.skillDirs,
      ENTRY_CONCURRENCY,
      async (walked): Promise<ScannedEntry> => {
        let effective: WalkedSkillDir = walked;
        let skillMd = null;
        if (walked.hasSkillMd && walked.skillMdPath !== null) {
          try {
            skillMd = await cache.read(walked.skillMdPath, path.basename(walked.lexicalPath));
          } catch {
            effective = {
              ...walked,
              issues: [
                ...walked.issues,
                {
                  code: "unreadable-path",
                  severity: "error",
                  message: "SKILL.md could not be read",
                },
              ],
            };
          }
        }
        const blockingCodes = new Set([
          "broken-symlink",
          "external-symlink-target",
          "unreadable-path",
        ]);
        const collectable =
          effective.realPath !== null &&
          !effective.issues.some((issue) => blockingCodes.has(issue.code));
        let tree = null;
        if (collectable) {
          try {
            tree = await collectSkillDirTree(effective.lexicalPath, {
              computeDigest: true,
              os: context.os,
              boundaryRealDirs: boundaries,
            });
          } catch {
            tree = null;
          }
        }
        return { walked: effective, skillMd, tree };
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
    instanceCount: inventory.instanceCountByRoot.get(root.rootId) ?? 0,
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
