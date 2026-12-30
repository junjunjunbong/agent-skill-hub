import fs from "node:fs/promises";
import path from "node:path";
import type { RootLinkType, RootPathStatus } from "../../shared/contracts/platforms.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside } from "../paths.js";

export interface RootEvaluation {
  status: RootPathStatus;
  linkType: RootLinkType;
  realPath: string | null;
  skillDirCount: number | null;
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Evaluates one expanded global root path (plan §8.2). Never throws for
 * expected filesystem states: a missing directory is a status, not an error,
 * and a permission failure never aborts the caller's loop.
 *
 * External symlink targets are reported but their contents are NOT read
 * (plan §14.2) unless the target lies in an explicitly approved directory
 * passed through `additionalBoundaryDirs`.
 */
export async function evaluateRootPath(
  expandedPath: string,
  opts: {
    homeDir: string;
    os: SupportedOs;
    disabled?: boolean;
    /**
     * Approved base the real path must stay inside. Defaults to the home
     * directory; project roots pass the (approved) project directory so a
     * project outside $HOME is not misreported as external (plan §14.2).
     */
    boundaryDir?: string;
    /**
     * Further approved directories the real path may resolve into, e.g. an
     * approved root that a whole platform root is symlinked to. Entries that
     * do not currently exist authorize nothing.
     */
    additionalBoundaryDirs?: readonly string[];
  },
): Promise<RootEvaluation> {
  if (opts.disabled === true) {
    return { status: "user-disabled", linkType: "missing", realPath: null, skillDirCount: null };
  }

  let linkType: RootLinkType;
  try {
    const stats = await fs.lstat(expandedPath);
    linkType = stats.isSymbolicLink() ? "symlink" : stats.isDirectory() ? "directory" : "other";
  } catch (error) {
    if (isPermissionError(error)) {
      return {
        status: "permission-denied",
        linkType: "other",
        realPath: null,
        skillDirCount: null,
      };
    }
    return { status: "missing", linkType: "missing", realPath: null, skillDirCount: null };
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(expandedPath);
  } catch (error) {
    if (isPermissionError(error)) {
      return { status: "permission-denied", linkType, realPath: null, skillDirCount: null };
    }
    // A symlink pointing at nothing: the lexical path exists but no directory does.
    return { status: "missing", linkType, realPath: null, skillDirCount: null };
  }

  // Covers both symlinked roots and roots under symlinked ancestors: if the
  // real location escapes the approved boundary, do not read its contents.
  // The boundary itself is realpath-resolved first, otherwise a home behind
  // a symlink (e.g. /var -> /private/var) would flag everything.
  let realBoundaryDir = opts.boundaryDir ?? opts.homeDir;
  try {
    realBoundaryDir = await fs.realpath(realBoundaryDir);
  } catch {
    // Unresolvable boundary: fall back to the lexical comparison.
  }
  const realBoundaryDirs = [realBoundaryDir];
  for (const dir of opts.additionalBoundaryDirs ?? []) {
    try {
      realBoundaryDirs.push(await fs.realpath(dir));
    } catch {
      // Fail closed: a missing approved directory widens nothing.
    }
  }
  if (!realBoundaryDirs.some((boundary) => isPathInside(boundary, realPath, opts.os))) {
    return { status: "external-symlink", linkType, realPath, skillDirCount: null };
  }

  if (linkType === "other") {
    // A file where a skills directory was expected: nothing scannable exists.
    return { status: "missing", linkType, realPath, skillDirCount: null };
  }

  let entries;
  try {
    entries = await fs.readdir(expandedPath, { withFileTypes: true });
  } catch (error) {
    if (isPermissionError(error)) {
      return { status: "permission-denied", linkType, realPath, skillDirCount: null };
    }
    return { status: "missing", linkType, realPath, skillDirCount: null };
  }

  let skillDirCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    try {
      const stats = await fs.stat(path.join(expandedPath, entry.name, "SKILL.md"));
      if (stats.isFile()) {
        skillDirCount += 1;
      }
    } catch {
      // Child without a readable SKILL.md — counted as a problem candidate in Phase 2.
    }
  }

  return {
    status: skillDirCount > 0 ? "exists-with-skills" : "exists-empty",
    linkType,
    realPath,
    skillDirCount,
  };
}
