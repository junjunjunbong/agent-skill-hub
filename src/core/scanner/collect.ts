import fs from "node:fs/promises";
import path from "node:path";
import type { FileTreeEntry, SkillIssue } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { computeTreeDigest } from "../identity/tree-digest.js";
import { sha256Hex } from "../ids.js";
import { DEFAULT_EXCLUDED_DIR_NAMES, DEFAULT_MAX_DEPTH } from "./walk.js";

/** File-tree collection cap per skill directory (plan §9.3). */
export const DEFAULT_MAX_TREE_ENTRIES = 500;

export interface CollectedTree {
  entries: FileTreeEntry[];
  truncated: boolean;
  fileCount: number;
  totalSizeBytes: number;
  /** Latest file modification time seen (ISO), null for empty dirs. */
  latestModifiedAt: string | null;
  /** Relative paths of subdirectories containing their own SKILL.md (H009 input). */
  nestedSkillDirs: string[];
  /**
   * SHA-256 over the sorted (relative path, size) file list. Deliberately
   * excludes mtime so byte-identical copies produce the same manifest and
   * collapse into one variant; mtime only drives cache invalidation.
   * A fast browsing fingerprint, not proof of equal content: see `treeDigest`.
   */
  manifestHash: string;
  /** Full package-content digest; set only with `computeDigest`, null when incomplete. */
  treeDigest?: string | null;
  /** Whether the digest covers every file; set only with `computeDigest`. */
  contentComplete?: boolean;
  /** Why the digest is incomplete; set only with `computeDigest`. */
  incompleteReasons?: string[];
  issues: SkillIssue[];
}

export interface CollectTreeOptions {
  /** `maxEntries`, `maxDepth` and `excludedDirNames` shape the fast listing only. */
  maxEntries?: number;
  maxDepth?: number;
  excludedDirNames?: ReadonlySet<string>;
  /** Also hash every byte of the package into `treeDigest` (default false). */
  computeDigest?: boolean;
  /** Digest semantics and read boundary, see `ComputeTreeDigestOptions`. */
  os?: SupportedOs;
  boundaryRealDirs?: readonly string[];
}

/**
 * Collects the file tree, metadata and manifest of one skill directory
 * (plan §9.2 steps 10 and 12). Symlinks inside a skill directory are listed
 * but never followed, so tree collection can neither cycle nor escape the
 * approved roots. Unreadable children become issues, not failures.
 */
export async function collectSkillDirTree(
  skillDirLexical: string,
  opts: CollectTreeOptions = {},
): Promise<CollectedTree> {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_TREE_ENTRIES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const excluded = opts.excludedDirNames ?? DEFAULT_EXCLUDED_DIR_NAMES;

  const entries: FileTreeEntry[] = [];
  const manifest: Array<[string, number]> = [];
  const nestedSkillDirs: string[] = [];
  const issues: SkillIssue[] = [];
  let truncated = false;
  let fileCount = 0;
  let totalSizeBytes = 0;
  let latestMtimeMs: number | null = null;

  const toRel = (absolute: string): string =>
    path.relative(skillDirLexical, absolute).split(path.sep).join("/");

  const visit = async (dirAbsolute: string, depth: number): Promise<void> => {
    if (truncated) {
      return;
    }
    let dirents;
    try {
      dirents = await fs.readdir(dirAbsolute, { withFileTypes: true });
    } catch {
      issues.push({
        code: "unreadable-path",
        severity: "error",
        message: `directory could not be listed: ${toRel(dirAbsolute) || "."}`,
      });
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        issues.push({
          code: "file-tree-truncated",
          severity: "info",
          message: `file tree collection stopped at ${maxEntries} entries`,
        });
        return;
      }
      const childAbsolute = path.join(dirAbsolute, dirent.name);
      const rel = toRel(childAbsolute);

      if (dirent.isSymbolicLink()) {
        // Listed, never followed: no size, no descent (plan §14.2 safety).
        entries.push({ path: rel, kind: "symlink", sizeBytes: null, modifiedAt: null });
        continue;
      }

      if (dirent.isDirectory()) {
        entries.push({ path: rel, kind: "directory", sizeBytes: null, modifiedAt: null });
        if (excluded.has(dirent.name)) {
          continue;
        }
        if (depth + 1 <= maxDepth) {
          await visit(childAbsolute, depth + 1);
        }
        continue;
      }

      if (!dirent.isFile()) {
        entries.push({ path: rel, kind: "other", sizeBytes: null, modifiedAt: null });
        continue;
      }

      let stats;
      try {
        stats = await fs.stat(childAbsolute);
      } catch {
        entries.push({ path: rel, kind: "file", sizeBytes: null, modifiedAt: null });
        continue;
      }
      entries.push({
        path: rel,
        kind: "file",
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      });
      manifest.push([rel, stats.size]);
      fileCount += 1;
      totalSizeBytes += stats.size;
      if (latestMtimeMs === null || stats.mtimeMs > latestMtimeMs) {
        latestMtimeMs = stats.mtimeMs;
      }
      if (dirent.name === "SKILL.md" && depth > 0) {
        nestedSkillDirs.push(toRel(dirAbsolute));
      }
    }
  };

  await visit(skillDirLexical, 0);

  // The listing caps are not forwarded: they would turn a browsing limit into
  // a silently narrower (or missing) content digest.
  const digest = opts.computeDigest
    ? await computeTreeDigest(skillDirLexical, {
        os: opts.os,
        boundaryRealDirs: opts.boundaryRealDirs,
      })
    : null;

  manifest.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    entries,
    truncated,
    fileCount,
    totalSizeBytes,
    latestModifiedAt: latestMtimeMs === null ? null : new Date(latestMtimeMs).toISOString(),
    nestedSkillDirs,
    manifestHash: sha256Hex(JSON.stringify(manifest)),
    ...(digest === null
      ? {}
      : {
          treeDigest: digest.digest,
          contentComplete: digest.complete,
          incompleteReasons: digest.incompleteReasons,
        }),
    issues,
  };
}
