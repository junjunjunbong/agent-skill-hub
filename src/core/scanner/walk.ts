import fs from "node:fs/promises";
import path from "node:path";
import type { InstanceLinkType, SkillIssue } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId } from "../paths.js";

/** Default recursion depth below a scan root (plan §9.3). */
export const DEFAULT_MAX_DEPTH = 6;

/** Directory names never descended into (plan §9.3). */
export const DEFAULT_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".cache",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
]);

/**
 * One directory the walker decided to surface: either a skill directory
 * (SKILL.md present) or a problem candidate (broken symlink, unreadable dir,
 * external symlink target, immediate child without any skill beneath it).
 * Problem entries are results, not errors — nothing is dropped (plan §9.3).
 */
export interface WalkedSkillDir {
  lexicalPath: string;
  /** Resolved real path; null when resolution failed (broken link etc.). */
  realPath: string | null;
  linkType: InstanceLinkType;
  /** Raw readlink value for symlinks. */
  symlinkTarget: string | null;
  hasSkillMd: boolean;
  skillMdPath: string | null;
  /** Depth below the scan root (root itself = 0). */
  depth: number;
  issues: SkillIssue[];
}

export interface WalkResult {
  skillDirs: WalkedSkillDir[];
  /** Root-level problems that belong to no single entry (e.g. depth cap hit). */
  rootIssues: SkillIssue[];
}

export interface WalkRootOptions {
  os: SupportedOs;
  /**
   * Realpath'd directories that reads must stay inside (the real home dir
   * plus approved project roots). Symlink targets escaping every boundary are
   * reported but never read (plan §14.2).
   */
  boundaryRealDirs: readonly string[];
  maxDepth?: number;
  excludedDirNames?: ReadonlySet<string>;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

interface TopLevelContainer {
  lexicalPath: string;
  realPath: string;
  linkType: InstanceLinkType;
  symlinkTarget: string | null;
  /** Entries recorded anywhere beneath; 0 means "nothing skill-like here". */
  recordsBeneath: number;
  /** Aliases of already-walked containers are never flagged as empty. */
  exempt: boolean;
}

/**
 * Recursively walks one scan root (plan §9.2 step 7, §9.3): lstat-first link
 * detection, real-path visited set against symlink cycles, bounded depth,
 * excluded directory names, and per-entry issues instead of thrown errors.
 * A directory containing SKILL.md is one skill root; recursion stops there.
 */
export async function walkRoot(
  rootLexicalPath: string,
  opts: WalkRootOptions,
): Promise<WalkResult> {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const excluded = opts.excludedDirNames ?? DEFAULT_EXCLUDED_DIR_NAMES;
  const skillDirs: WalkedSkillDir[] = [];
  const rootIssues: SkillIssue[] = [];
  let depthExceededReported = false;

  let rootReal: string;
  try {
    rootReal = await fs.realpath(rootLexicalPath);
  } catch {
    rootIssues.push({
      code: "unreadable-path",
      severity: "error",
      message: `scan root could not be resolved: ${rootLexicalPath}`,
    });
    return { skillDirs, rootIssues };
  }

  // The root itself may be a single skill directory (e.g. a bare project
  // "skills" pattern pointing straight at one skill).
  if (await isFile(path.join(rootLexicalPath, "SKILL.md"))) {
    skillDirs.push({
      lexicalPath: rootLexicalPath,
      realPath: rootReal,
      linkType: "directory",
      symlinkTarget: null,
      hasSkillMd: true,
      skillMdPath: path.join(rootLexicalPath, "SKILL.md"),
      depth: 0,
      issues: [],
    });
    return { skillDirs, rootIssues };
  }

  const visitedReal = new Set<string>([normalizePathForId(rootReal, opts.os)]);
  const topLevel = new Map<string, TopLevelContainer>();

  const insideBoundary = (real: string): boolean =>
    opts.boundaryRealDirs.some((boundary) => isPathInside(boundary, real, opts.os));

  const reportDepthExceeded = (): void => {
    if (!depthExceededReported) {
      depthExceededReported = true;
      rootIssues.push({
        code: "scan-depth-exceeded",
        severity: "info",
        message: `directories below depth ${maxDepth} were not scanned`,
      });
    }
  };

  const exemptTop = (topKey: string | null): void => {
    if (topKey !== null) {
      const container = topLevel.get(topKey);
      if (container !== undefined) {
        container.exempt = true;
      }
    }
  };

  const record = (entry: WalkedSkillDir, topKey: string | null): void => {
    skillDirs.push(entry);
    if (topKey !== null) {
      const container = topLevel.get(topKey);
      if (container !== undefined) {
        container.recordsBeneath += 1;
      }
    }
  };

  const walkDir = async (
    dirLexical: string,
    dirReal: string,
    depth: number,
    topKey: string | null,
  ): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dirLexical, { withFileTypes: true });
    } catch {
      // A container we cannot list: surface it, keep scanning everything else.
      record(
        {
          lexicalPath: dirLexical,
          realPath: dirReal,
          linkType: "directory",
          symlinkTarget: null,
          hasSkillMd: false,
          skillMdPath: null,
          depth,
          issues: [
            {
              code: "unreadable-path",
              severity: "error",
              message: "directory could not be listed (permission denied?)",
            },
          ],
        },
        topKey,
      );
      return;
    }

    // Deterministic order; plain directories before symlinks so canonical
    // containers are visited before their aliases.
    const dirEntries = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => {
        const rankA = a.isSymbolicLink() ? 1 : 0;
        const rankB = b.isSymbolicLink() ? 1 : 0;
        if (rankA !== rankB) {
          return rankA - rankB;
        }
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });

    for (const entry of dirEntries) {
      if (excluded.has(entry.name)) {
        continue;
      }
      const childLexical = path.join(dirLexical, entry.name);
      const childDepth = depth + 1;
      const childTopKey = depth === 0 ? childLexical : topKey;

      if (entry.isSymbolicLink()) {
        await visitSymlink(childLexical, dirReal, childDepth, childTopKey);
      } else {
        await visitDirectory(childLexical, dirReal, entry.name, childDepth, childTopKey);
      }
    }
  };

  const visitDirectory = async (
    childLexical: string,
    parentReal: string,
    name: string,
    childDepth: number,
    topKey: string | null,
  ): Promise<void> => {
    // The entry is a plain directory, so its real path is just the parent's
    // real path plus its name — no extra realpath syscall needed.
    const childReal = path.join(parentReal, name);
    if (await isFile(path.join(childLexical, "SKILL.md"))) {
      record(
        {
          lexicalPath: childLexical,
          realPath: childReal,
          linkType: "directory",
          symlinkTarget: null,
          hasSkillMd: true,
          skillMdPath: path.join(childLexical, "SKILL.md"),
          depth: childDepth,
          issues: [],
        },
        topKey,
      );
      return;
    }

    const normReal = normalizePathForId(childReal, opts.os);
    if (visitedReal.has(normReal)) {
      return;
    }
    if (childDepth >= maxDepth) {
      // Depth-cut containers may hold unseen skills: never call them empty.
      exemptTop(topKey);
      reportDepthExceeded();
      return;
    }
    visitedReal.add(normReal);
    if (childDepth === 1) {
      topLevel.set(childLexical, {
        lexicalPath: childLexical,
        realPath: childReal,
        linkType: "directory",
        symlinkTarget: null,
        recordsBeneath: 0,
        exempt: false,
      });
    }
    await walkDir(childLexical, childReal, childDepth, topKey);
  };

  const visitSymlink = async (
    childLexical: string,
    parentReal: string,
    childDepth: number,
    topKey: string | null,
  ): Promise<void> => {
    let symlinkTarget: string | null;
    try {
      symlinkTarget = await fs.readlink(childLexical);
    } catch {
      symlinkTarget = null;
    }

    let childReal: string;
    try {
      childReal = await fs.realpath(childLexical);
    } catch {
      record(
        {
          lexicalPath: childLexical,
          realPath: null,
          linkType: "symlink",
          symlinkTarget,
          hasSkillMd: false,
          skillMdPath: null,
          depth: childDepth,
          issues: [
            {
              code: "broken-symlink",
              severity: "error",
              message: `symlink target does not exist${symlinkTarget === null ? "" : `: ${symlinkTarget}`}`,
            },
          ],
        },
        topKey,
      );
      return;
    }

    let targetIsDir: boolean;
    try {
      targetIsDir = (await fs.stat(childLexical)).isDirectory();
    } catch {
      targetIsDir = false;
    }
    if (!targetIsDir) {
      // A symlink to a file is not a skill directory candidate.
      return;
    }

    if (!insideBoundary(childReal)) {
      // Plan §14.2: report the escape, never read external content.
      record(
        {
          lexicalPath: childLexical,
          realPath: childReal,
          linkType: "symlink",
          symlinkTarget,
          hasSkillMd: false,
          skillMdPath: null,
          depth: childDepth,
          issues: [
            {
              code: "external-symlink-target",
              severity: "warning",
              message: `symlink target is outside every approved root: ${childReal}`,
            },
          ],
        },
        topKey,
      );
      return;
    }

    if (await isFile(path.join(childLexical, "SKILL.md"))) {
      record(
        {
          lexicalPath: childLexical,
          realPath: childReal,
          linkType: "symlink",
          symlinkTarget,
          hasSkillMd: true,
          skillMdPath: path.join(childLexical, "SKILL.md"),
          depth: childDepth,
          issues: [],
        },
        topKey,
      );
      return;
    }

    // A symlinked container directory.
    const normReal = normalizePathForId(childReal, opts.os);
    if (visitedReal.has(normReal)) {
      if (isPathInside(childReal, parentReal, opts.os)) {
        // The target contains the directory we are standing in: a true cycle.
        record(
          {
            lexicalPath: childLexical,
            realPath: childReal,
            linkType: "symlink",
            symlinkTarget,
            hasSkillMd: false,
            skillMdPath: null,
            depth: childDepth,
            issues: [
              {
                code: "symlink-cycle",
                severity: "warning",
                message: "symlink points back into one of its own ancestors",
              },
            ],
          },
          topKey,
        );
      } else if (childDepth === 1) {
        // Alias of an already-walked container: its contents were recorded
        // once already, so it must not look like an empty candidate.
        topLevel.set(childLexical, {
          lexicalPath: childLexical,
          realPath: childReal,
          linkType: "symlink",
          symlinkTarget,
          recordsBeneath: 0,
          exempt: true,
        });
      }
      return;
    }

    if (childDepth >= maxDepth) {
      exemptTop(topKey);
      reportDepthExceeded();
      return;
    }
    visitedReal.add(normReal);
    if (childDepth === 1) {
      topLevel.set(childLexical, {
        lexicalPath: childLexical,
        realPath: childReal,
        linkType: "symlink",
        symlinkTarget,
        recordsBeneath: 0,
        exempt: false,
      });
    }
    await walkDir(childLexical, childReal, childDepth, topKey);
  };

  await walkDir(rootLexicalPath, rootReal, 0, null);

  // Immediate children that yielded nothing skill-like are the plan's
  // optional problem candidates (§9.3, H002 input).
  for (const container of topLevel.values()) {
    if (!container.exempt && container.recordsBeneath === 0) {
      skillDirs.push({
        lexicalPath: container.lexicalPath,
        realPath: container.realPath,
        linkType: container.linkType,
        symlinkTarget: container.symlinkTarget,
        hasSkillMd: false,
        skillMdPath: null,
        depth: 1,
        issues: [
          {
            code: "missing-skill-md",
            severity: "warning",
            message: "directory sits in a skills root but contains no SKILL.md",
          },
        ],
      });
    }
  }

  return { skillDirs, rootIssues };
}
