import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { InstanceLinkType, SkillIssue } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId } from "../paths.js";
import { detectHubManagedMarker } from "../policy/ownership.js";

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
  /**
   * Whether the resolved directory itself is writable; null when unknown or
   * deliberately not probed (broken link, target outside every boundary).
   */
  fsWritable?: boolean | null;
  /**
   * Whether the directory holding this entry lets it be renamed or removed
   * (for a symlink: the link's own parent, not its target's); null if unknown.
   */
  parentDirWritable?: boolean | null;
  /** `.hub-managed.json` exists inside as a regular file. */
  hasHubManagedMarker?: boolean;
  /** Raw lstat mode of the entry itself (a link's own mode); null if unknown. */
  fileMode?: number | null;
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
  /**
   * Exact names of directories to pass over without a trace, on top of
   * `excludedDirNames`. Only for what the caller knows to be temporary: anything
   * hidden here is hidden from the user as well.
   */
  ignoredDirNames?: ReadonlySet<string>;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

interface DirectoryProbe {
  writable: boolean | null;
  sticky: boolean;
  uid: number;
}

/** Node exposes no S_ISVTX constant. */
const STICKY_BIT = 0o1000;

/** Reads writability without changing anything; null when it is no directory. */
async function probeDirectory(dirReal: string, os: SupportedOs): Promise<DirectoryProbe | null> {
  let stats;
  try {
    stats = await fs.lstat(dirReal);
  } catch {
    return null;
  }
  if (!stats.isDirectory()) {
    return null;
  }
  const probe = { sticky: (stats.mode & STICKY_BIT) !== 0, uid: stats.uid };
  if (os === "win32") {
    // access(W_OK) is unreliable for Windows directories, so only the read-only
    // attribute is checked. Neither sees ACLs: preflight must still try.
    return { ...probe, writable: (stats.mode & 0o222) !== 0 };
  }
  try {
    // Changing directory entries needs search permission as well as write.
    await fs.access(dirReal, fsConstants.W_OK | fsConstants.X_OK);
    return { ...probe, writable: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const denied = code === "EACCES" || code === "EPERM" || code === "EROFS";
    return { ...probe, writable: denied ? false : null };
  }
}

/** Applies the sticky-bit rule (e.g. /tmp): only owners may remove an entry. */
function allowsEntryRemoval(
  parent: DirectoryProbe | null,
  entryUid: number | null,
): boolean | null {
  if (parent === null) {
    return null;
  }
  const uid = process.getuid?.();
  if (parent.writable !== true || !parent.sticky || uid === undefined || uid === 0) {
    return parent.writable;
  }
  if (parent.uid === uid) {
    return true;
  }
  return entryUid === null ? null : entryUid === uid;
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

  const insideBoundary = (real: string): boolean =>
    opts.boundaryRealDirs.some((boundary) => isPathInside(boundary, real, opts.os));

  // The caller evaluated the root earlier; it may lead elsewhere by now.
  if (!insideBoundary(rootReal)) {
    rootIssues.push({
      code: "external-symlink-target",
      severity: "warning",
      message: `scan root is outside every approved root: ${rootReal}`,
    });
    return { skillDirs, rootIssues };
  }

  /** Siblings share one parent, so each directory is probed as parent once. */
  const parentProbes = new Map<string, DirectoryProbe | null>();

  /** Adds the filesystem evidence ownership classification relies on. */
  const withAuthority = async (
    entry: WalkedSkillDir,
    parentReal: string | null,
  ): Promise<WalkedSkillDir> => {
    let entryStats = null;
    try {
      entryStats = await fs.lstat(entry.lexicalPath);
    } catch {
      // Vanished or not searchable: stays unknown.
    }

    let parent: DirectoryProbe | null = null;
    if (parentReal !== null && insideBoundary(parentReal)) {
      const cached = parentProbes.get(parentReal);
      parent = cached === undefined ? await probeDirectory(parentReal, opts.os) : cached;
      parentProbes.set(parentReal, parent);
    }

    // Broken links have no target; external targets are never inspected.
    const target =
      entry.realPath !== null && insideBoundary(entry.realPath)
        ? { realPath: entry.realPath, probe: await probeDirectory(entry.realPath, opts.os) }
        : null;

    return {
      ...entry,
      fsWritable: target?.probe?.writable ?? null,
      parentDirWritable: allowsEntryRemoval(parent, entryStats?.uid ?? null),
      hasHubManagedMarker:
        target !== null && target.probe !== null && (await detectHubManagedMarker(target.realPath)),
      fileMode: entryStats?.mode ?? null,
    };
  };

  const realParentOfRoot = async (): Promise<string | null> => {
    try {
      return await fs.realpath(path.dirname(rootLexicalPath));
    } catch {
      return null;
    }
  };

  // The root itself may be a single skill directory (e.g. a bare project
  // "skills" pattern pointing straight at one skill).
  if (await isFile(path.join(rootLexicalPath, "SKILL.md"))) {
    skillDirs.push(
      await withAuthority(
        {
          lexicalPath: rootLexicalPath,
          realPath: rootReal,
          linkType: "directory",
          symlinkTarget: null,
          hasSkillMd: true,
          skillMdPath: path.join(rootLexicalPath, "SKILL.md"),
          depth: 0,
          issues: [],
        },
        await realParentOfRoot(),
      ),
    );
    return { skillDirs, rootIssues };
  }

  const visitedReal = new Set<string>([normalizePathForId(rootReal, opts.os)]);
  const topLevel = new Map<string, TopLevelContainer>();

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

  const record = async (
    entry: WalkedSkillDir,
    parentReal: string | null,
    topKey: string | null,
  ): Promise<void> => {
    skillDirs.push(await withAuthority(entry, parentReal));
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
    /** Real path of the directory holding this one (a link's parent if linked). */
    parentReal: string | null,
    depth: number,
    topKey: string | null,
  ): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dirLexical, { withFileTypes: true });
    } catch {
      // A container we cannot list: surface it, keep scanning everything else.
      await record(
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
        parentReal,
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
      if (
        excluded.has(entry.name) ||
        // Only a real directory: a link of that name is not the caller's.
        (entry.isDirectory() && opts.ignoredDirNames?.has(entry.name))
      ) {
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
      await record(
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
        parentReal,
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
    await walkDir(childLexical, childReal, parentReal, childDepth, topKey);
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
      await record(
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
        parentReal,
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
      await record(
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
        parentReal,
        topKey,
      );
      return;
    }

    if (await isFile(path.join(childLexical, "SKILL.md"))) {
      await record(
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
        parentReal,
        topKey,
      );
      return;
    }

    // A symlinked container directory.
    const normReal = normalizePathForId(childReal, opts.os);
    if (visitedReal.has(normReal)) {
      if (isPathInside(childReal, parentReal, opts.os)) {
        // The target contains the directory we are standing in: a true cycle.
        await record(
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
          parentReal,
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
    await walkDir(childLexical, childReal, parentReal, childDepth, topKey);
  };

  await walkDir(rootLexicalPath, rootReal, await realParentOfRoot(), 0, null);

  // Immediate children that yielded nothing skill-like are the plan's
  // optional problem candidates (§9.3, H002 input).
  for (const container of topLevel.values()) {
    if (!container.exempt && container.recordsBeneath === 0) {
      skillDirs.push(
        await withAuthority(
          {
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
          },
          rootReal,
        ),
      );
    }
  }

  return { skillDirs, rootIssues };
}
