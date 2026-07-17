import type { GlobalRootDto, PlatformDto, ScanRootDto } from "../../shared/contracts/platforms.js";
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
      pending = evaluateRootPath(expandedPath, { homeDir: ctx.homeDir, os: ctx.os, disabled });
      evaluations.set(key, pending);
    }
    return pending;
  };

  interface CandidateRow {
    def: PlatformDefinition;
    template: string;
    expandedPath: string;
    os: SupportedOs[];
    priority: number;
    evaluation: RootEvaluation;
    /** Merge key: real path when resolvable, lexical path otherwise. */
    mergeKey: string;
  }

  const rows: CandidateRow[] = [];
  for (const def of defs) {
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
        evaluation,
        mergeKey: normalizePathForId(evaluation.realPath ?? expandedPath, ctx.os),
      });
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

  const scanRoots: ScanRootDto[] = [];
  for (const [mergeKey, group] of byMergeKey) {
    const first = group[0];
    if (first === undefined) {
      continue;
    }
    const platformIds = [...new Set(group.map((row) => row.def.id))];
    const status = first.evaluation.status;
    scanRoots.push({
      rootId: rootIdFor(first.evaluation.realPath ?? first.expandedPath, ctx.os),
      path: first.expandedPath,
      realPath: first.evaluation.realPath,
      status,
      scannable: status === "exists-empty" || status === "exists-with-skills",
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

    let detection: PlatformDto["detection"] = globalRoots.some(
      (root) => root.status === "exists-empty" || root.status === "exists-with-skills",
    )
      ? "detected"
      : "not-detected";
    if (detection === "not-detected") {
      for (const signal of def.detectionSignals) {
        const expanded = expandPathTemplate(signal.path, ctx.homeDir, ctx.os);
        if (await pathExists(expanded)) {
          detection = "detected";
          break;
        }
      }
    }

    platforms.push({
      id: def.id,
      displayName: def.displayName,
      category: def.category,
      builtin: def.category !== "custom",
      enabledByDefault: def.enabledByDefault,
      sharedRootGroup: def.sharedRootGroup ?? null,
      detection,
      globalRoots,
      projectRootPatterns: def.projectRootPatterns,
    });
  }

  return { platforms, scanRoots };
}
