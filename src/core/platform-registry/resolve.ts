import type {
  GlobalRootDto,
  PlatformDetectionEvidence,
  PlatformDetectionStatus,
  PlatformDto,
  PlatformEvidenceLevel,
  RootPathStatus,
  ScanRootDto,
} from "../../shared/contracts/platforms.js";
import type { SupportedOs } from "../../shared/os.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import { expandPathTemplate, normalizePathForId, rootIdFor } from "../paths.js";
import { SHARED_ROOT_GROUPS } from "./builtin-platforms.data.js";
import { evaluateRootPath, type RootEvaluation } from "./status.js";

export interface ResolveContext {
  homeDir: string;
  os: SupportedOs;
  /** Built-in platform ids the user turned off; their roots report user-disabled. */
  disabledPlatformIds?: ReadonlySet<string>;
  /** Extra realpath-resolved approved roots that symlinked platform roots may point into. */
  additionalBoundaryDirs?: readonly string[];
  /**
   * Full platform list to compute shared-root peers against when `defs` is only
   * a subset (e.g. one platform's detail view). Only `defs` are returned, but
   * their `sharedWithPlatformIds` match a full resolution. Defaults to `defs`.
   */
  peerDefs?: readonly PlatformDefinition[];
}

export interface ResolvedPlatforms {
  platforms: PlatformDto[];
  scanRoots: ScanRootDto[];
}

async function pathExists(path: string): Promise<boolean> {
  const { access } = await import("node:fs/promises");
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isActiveStatus(status: RootPathStatus): boolean {
  return status === "exists-empty" || status === "exists-with-skills";
}

/** Peers in their own order, with requested definitions taking precedence by id. */
function mergeWithPeers(
  defs: readonly PlatformDefinition[],
  peerDefs: readonly PlatformDefinition[] | undefined,
): readonly PlatformDefinition[] {
  if (peerDefs === undefined) {
    return defs;
  }
  const requested = new Map(defs.map((def) => [def.id, def]));
  const peerIds = new Set(peerDefs.map((peer) => peer.id));
  return [
    ...peerDefs.map((peer) => requested.get(peer.id) ?? peer),
    ...defs.filter((def) => !peerIds.has(def.id)),
  ];
}

/**
 * A shared cross-tool directory proves compatibility, not installation: it
 * yields "directory-present" but stays "not-detected". Only a path belonging
 * to the product itself counts as installation evidence.
 */
function classifyEvidence(evidence: readonly PlatformDetectionEvidence[]): {
  detection: PlatformDetectionStatus;
  evidenceLevel: PlatformEvidenceLevel;
} {
  const present = evidence.filter((item) => item.exists);
  if (present.some((item) => item.kind !== "shared-root-only")) {
    return { detection: "detected", evidenceLevel: "installation-detected" };
  }
  return {
    detection: "not-detected",
    evidenceLevel: present.length > 0 ? "directory-present" : "candidate",
  };
}

/**
 * Expands every platform's candidates for the current OS, evaluates each
 * unique path exactly once, and merges roots by real path so that a shared
 * directory like $HOME/.agents/skills becomes ONE scan root observed by many
 * platforms (plan §8.3) instead of one duplicated root per platform.
 */
export async function resolvePlatforms(
  defs: readonly PlatformDefinition[],
  ctx: ResolveContext,
): Promise<ResolvedPlatforms> {
  const evaluations = new Map<string, Promise<RootEvaluation>>();
  const evaluateOnce = (expandedPath: string, disabled: boolean): Promise<RootEvaluation> => {
    const key = `${disabled ? "off:" : "on:"}${normalizePathForId(expandedPath, ctx.os)}`;
    let pending = evaluations.get(key);
    if (pending === undefined) {
      pending = evaluateRootPath(expandedPath, {
        homeDir: ctx.homeDir,
        os: ctx.os,
        disabled,
        ...(ctx.additionalBoundaryDirs === undefined
          ? {}
          : { additionalBoundaryDirs: ctx.additionalBoundaryDirs }),
      });
      evaluations.set(key, pending);
    }
    return pending;
  };

  const existence = new Map<string, Promise<boolean>>();
  const existsOnce = (expandedPath: string): Promise<boolean> => {
    const key = normalizePathForId(expandedPath, ctx.os);
    let pending = existence.get(key);
    if (pending === undefined) {
      pending = pathExists(expandedPath);
      existence.set(key, pending);
    }
    return pending;
  };

  interface CandidateRow {
    def: PlatformDefinition;
    template: string;
    expandedPath: string;
    os: SupportedOs[];
    priority: number;
    disabled: boolean;
    evaluation: RootEvaluation;
    /** Merge key: real path when resolvable, lexical path otherwise. */
    mergeKey: string;
  }

  const rows: CandidateRow[] = [];
  for (const def of mergeWithPeers(defs, ctx.peerDefs)) {
    const disabled = ctx.disabledPlatformIds?.has(def.id) === true || !def.enabledByDefault;
    const candidates = def.globalRootCandidates
      .filter((candidate) => candidate.os.includes(ctx.os))
      .sort((a, b) => b.priority - a.priority);
    for (const candidate of candidates) {
      const expandedPath = expandPathTemplate(candidate.path, ctx.homeDir, ctx.os);
      const evaluation = await evaluateOnce(expandedPath, disabled);
      rows.push({
        def,
        template: candidate.path,
        expandedPath,
        os: candidate.os,
        priority: candidate.priority,
        disabled,
        evaluation,
        mergeKey: normalizePathForId(evaluation.realPath ?? expandedPath, ctx.os),
      });
    }
  }

  // Disabled rows are never resolved, so they carry only a lexical key. Adopt
  // the key an enabled row found for the same path, or one directory behind a
  // symlinked ancestor would turn into two roots.
  const lexicalKey = (row: CandidateRow): string => normalizePathForId(row.expandedPath, ctx.os);
  const enabledKeys = new Map(
    rows.filter((row) => !row.disabled).map((row) => [lexicalKey(row), row.mergeKey]),
  );
  for (const row of rows) {
    if (row.disabled) {
      row.mergeKey = enabledKeys.get(lexicalKey(row)) ?? row.mergeKey;
    }
  }

  // Group by merge key: this is the shared-root deduplication.
  const byMergeKey = new Map<string, CandidateRow[]>();
  for (const row of rows) {
    const group = byMergeKey.get(row.mergeKey);
    if (group === undefined) {
      byMergeKey.set(row.mergeKey, [row]);
    } else {
      group.push(row);
    }
  }

  const sharedLabelByPath = new Map<string, string>();
  for (const group of SHARED_ROOT_GROUPS) {
    const expanded = expandPathTemplate(group.template, ctx.homeDir, ctx.os);
    sharedLabelByPath.set(normalizePathForId(expanded, ctx.os), group.displayName);
  }

  const requestedIds = new Set(defs.map((def) => def.id));
  const scanRoots: ScanRootDto[] = [];
  for (const [mergeKey, group] of byMergeKey) {
    // A platform the user turned off neither observes a root nor hides it from
    // the enabled ones; the root counts as disabled only when all of them are.
    const enabled = group.filter((row) => !row.disabled);
    const first = enabled[0] ?? group[0];
    // Roots reached only by peers are context, not part of the requested plan.
    if (first === undefined || !group.some((row) => requestedIds.has(row.def.id))) {
      continue;
    }
    const platformIds = [...new Set(enabled.map((row) => row.def.id))];
    const status = first.evaluation.status;
    scanRoots.push({
      rootId: rootIdFor(first.evaluation.realPath ?? first.expandedPath, ctx.os),
      path: first.expandedPath,
      realPath: first.evaluation.realPath,
      status,
      scannable: isActiveStatus(status),
      platformIds,
      sourceLabel: sharedLabelByPath.get(mergeKey) ?? null,
    });
  }
  scanRoots.sort(
    (a, b) => b.platformIds.length - a.platformIds.length || a.path.localeCompare(b.path),
  );

  const platforms: PlatformDto[] = [];
  for (const def of defs) {
    const ownRows = rows.filter((row) => row.def.id === def.id);
    const globalRoots: GlobalRootDto[] = ownRows.map((row) => {
      const peers = byMergeKey.get(row.mergeKey) ?? [];
      const sharedWith = [
        ...new Set(peers.map((peer) => peer.def.id).filter((id) => id !== def.id)),
      ];
      return {
        rootId: rootIdFor(row.evaluation.realPath ?? row.expandedPath, ctx.os),
        template: row.template,
        expandedPath: row.expandedPath,
        os: row.os,
        priority: row.priority,
        status: row.evaluation.status,
        linkType: row.evaluation.linkType,
        realPath: row.evaluation.realPath,
        skillDirCount: row.evaluation.skillDirCount,
        sharedWithPlatformIds: sharedWith,
      };
    });

    // Classified by lexical path, not real path: a product directory symlinked
    // to the shared root ($HOME/.codex/skills) is still the product's own.
    const evidence: PlatformDetectionEvidence[] = ownRows.map((row) => ({
      kind: sharedLabelByPath.has(normalizePathForId(row.expandedPath, ctx.os))
        ? "shared-root-only"
        : "candidate-root",
      path: row.expandedPath,
      exists: isActiveStatus(row.evaluation.status),
    }));
    for (const signal of def.detectionSignals) {
      const expandedPath = expandPathTemplate(signal.path, ctx.homeDir, ctx.os);
      evidence.push({
        kind:
          signal.sharedRootOnly === true
            ? "shared-root-only"
            : signal.kind === "file"
              ? "config-file"
              : "config-dir",
        path: expandedPath,
        exists: await existsOnce(expandedPath),
      });
    }
    const { detection, evidenceLevel } = classifyEvidence(evidence);

    platforms.push({
      id: def.id,
      displayName: def.displayName,
      category: def.category,
      builtin: def.category !== "custom",
      enabledByDefault: def.enabledByDefault,
      sharedRootGroup: def.sharedRootGroup ?? null,
      detection,
      evidenceLevel,
      evidence,
      ...(def.aliases === undefined ? {} : { aliases: def.aliases }),
      ...(def.supportsSymlinks === undefined ? {} : { supportsSymlinks: def.supportsSymlinks }),
      ...(def.nativeDisableSupport === undefined
        ? {}
        : { nativeDisableSupport: def.nativeDisableSupport }),
      ...(def.docsVerified === undefined ? {} : { docsVerified: def.docsVerified }),
      ...(def.needsRuntimeVerification === undefined
        ? {}
        : { needsRuntimeVerification: def.needsRuntimeVerification }),
      globalRoots,
      projectRootPatterns: def.projectRootPatterns,
    });
  }

  return { platforms, scanRoots };
}
