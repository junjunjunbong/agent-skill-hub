import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { CATALOG_EXCLUDED_ROOT_FILE_NAMES } from "../../shared/contracts/catalog.js";
import type {
  SkillInstanceDto,
  SkillVariantDto,
  TreeDigestManifestEntry,
  TreeDigestResult,
} from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { isPathInside } from "../paths.js";

/** Safety cap only: real packages are shallow, and hitting it yields no digest. */
export const DEFAULT_MAX_DIGEST_DEPTH = 64;

/**
 * Directories a *scan* leaves out of its digests: caches, dependencies,
 * environments and VCS data that tools regenerate next to a skill, so running
 * a script in one of two identical copies does not turn them into a conflict.
 *
 * `computeTreeDigest` itself excludes nothing by default. A strict digest and
 * a scan digest of the same package agree only while none of these exist, so
 * code verifying a digest recorded by a scan has to pass `SCAN_DIGEST_EXCLUSIONS`.
 * `dist`, `build` and `target` stay covered: skills do ship built content.
 */
export const SCAN_DIGEST_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".venv",
  "venv",
  ".git",
  "node_modules",
]);

/** Files a scan leaves out of its digests: Finder metadata, never skill content. */
export const SCAN_DIGEST_EXCLUDED_FILE_NAMES: ReadonlySet<string> = new Set([".DS_Store"]);

/** Everything a scan leaves out, for computing and for verifying its digests alike. */
export const SCAN_DIGEST_EXCLUSIONS = {
  excludedDirNames: SCAN_DIGEST_EXCLUDED_DIR_NAMES,
  excludedFileNames: SCAN_DIGEST_EXCLUDED_FILE_NAMES,
  // The Hub's marker carries a nonce of its own in every copy, so covering it
  // would report identical managed copies as conflicting.
  excludedRootFileNames: CATALOG_EXCLUDED_ROOT_FILE_NAMES,
} as const;

export interface ComputeTreeDigestOptions {
  /**
   * Directory names the caller declares to be outside the package. Nothing is
   * excluded by default, not even `.git` or `node_modules`, so a content
   * change can never be missed silently. An excluded directory leaves
   * `complete` untouched: the digest then speaks for the narrowed package and
   * is only comparable with digests computed under the same exclusions.
   */
  excludedDirNames?: ReadonlySet<string>;
  /** Like `excludedDirNames`, for lower-case names that exclude every spelling. */
  excludedDirNamesAnyCase?: ReadonlySet<string>;
  /** Regular-file names outside the package, under the same terms as `excludedDirNames`. */
  excludedFileNames?: ReadonlySet<string>;
  /** Regular-file names excluded only at depth 0 (the skill root), never in subdirectories. */
  excludedRootFileNames?: ReadonlySet<string>;
  /**
   * Cap on the bytes hashed across the whole package (default unlimited);
   * exceeding it stops the walk and makes the result incomplete.
   */
  maxBytes?: number;
  /** Regular-file cap (default unlimited); exceeding it makes the result incomplete. */
  maxEntries?: number;
  /** Directory depth cap below the skill root; exceeding it makes the result incomplete. */
  maxDepth?: number;
  /** Decides executable and path semantics; defaults to the running platform. */
  os?: SupportedOs;
  /**
   * Realpath'd directories the package must live inside. When supplied, a
   * package resolving outside all of them is refused before anything is read.
   */
  boundaryRealDirs?: readonly string[];
}

export type TreeDigestComparison = "equal" | "different" | "unknown";

// A path swapped for a symlink or FIFO after listing must neither be followed
// nor block the open. Windows defines neither flag.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Canonical manifest text behind the digest: entries sorted by path, keys in a
 * fixed order. Timestamps, absolute paths and ownership are deliberately absent
 * so identical packages serialize identically on every machine.
 */
export function serializeTreeDigestManifest(entries: readonly TreeDigestManifestEntry[]): string {
  return JSON.stringify({
    formatVersion: 1,
    algorithm: "sha256",
    entries: [...entries]
      .sort((left, right) => byCodeUnit(left.path, right.path))
      .map(({ path: entryPath, type, sizeBytes, digest, executable }) => ({
        path: entryPath,
        type,
        sizeBytes,
        digest,
        executable,
      })),
  });
}

async function hashRegularFile(
  absolutePath: string,
  relPath: string,
  os: SupportedOs,
  /** Bytes this file may still use; nothing is read when it is larger. */
  byteBudget: number,
): Promise<{ entry: TreeDigestManifestEntry } | { reason: string } | { overBudget: true }> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(absolutePath, READ_FLAGS);
    const before = await handle.stat();
    if (!before.isFile()) {
      return { reason: `special-file:${relPath}` };
    }
    if (before.size > byteBudget) {
      return { overBudget: true };
    }
    const hash = createHash("sha256");
    let sizeBytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const bytes = chunk as Buffer;
      hash.update(bytes);
      sizeBytes += bytes.length;
      if (sizeBytes > byteBudget) {
        // The file grew while being read.
        return { overBudget: true };
      }
    }
    const after = await handle.stat();
    if (
      sizeBytes !== after.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      // A torn read describes no state the file was ever in.
      return { reason: `changed-during-read:${relPath}` };
    }
    return {
      entry: {
        path: relPath,
        type: "file",
        sizeBytes,
        digest: hash.digest("hex"),
        executable: os !== "win32" && (before.mode & 0o111) !== 0,
      },
    };
  } catch {
    return { reason: `unreadable-file:${relPath}` };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Whether a listed directory is still a real directory inside the package.
 * O_NOFOLLOW guards only the last path component, so a subdirectory swapped
 * for a link after it was listed has to be caught before it is entered.
 */
async function isDirectoryInside(
  rootReal: string,
  dirAbsolute: string,
  os: SupportedOs,
): Promise<boolean> {
  try {
    return (
      (await fs.lstat(dirAbsolute)).isDirectory() &&
      isPathInside(rootReal, await fs.realpath(dirAbsolute), os)
    );
  } catch {
    return false;
  }
}

/**
 * Computes the canonical content digest of one skill package by hashing the
 * raw bytes of every regular file. Unlike the scanner's fast `manifestHash`,
 * the result is fit for verification: anything that could not be covered
 * (symlinks, special files, unreadable paths, caps) is named in
 * `incompleteReasons` and withholds the digest instead of weakening it.
 *
 * The skill directory itself may be a symlink; links inside it are never
 * followed. Empty directories carry no content and are not represented.
 * Never throws for filesystem states.
 */
export async function computeTreeDigest(
  skillDirLexical: string,
  opts: ComputeTreeDigestOptions = {},
): Promise<TreeDigestResult> {
  const os = opts.os ?? toSupportedOs(process.platform);
  const maxEntries = opts.maxEntries ?? Number.POSITIVE_INFINITY;
  const maxBytes = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DIGEST_DEPTH;

  let hashedBytes = 0;
  const entries: TreeDigestManifestEntry[] = [];
  const incompleteReasons: string[] = [];
  let capped = false;

  const finish = (): TreeDigestResult => {
    entries.sort((left, right) => byCodeUnit(left.path, right.path));
    const complete = incompleteReasons.length === 0;
    return {
      formatVersion: 1,
      algorithm: "sha256",
      digest: complete ? sha256Hex(serializeTreeDigestManifest(entries)) : null,
      entries,
      complete,
      incompleteReasons,
    };
  };

  // Walking the resolved root keeps the directory that passed the boundary
  // check the one that is read, even if a root symlink is swapped meanwhile.
  let rootReal: string;
  try {
    rootReal = await fs.realpath(skillDirLexical);
  } catch {
    incompleteReasons.push("unreadable-dir:.");
    return finish();
  }
  if (
    opts.boundaryRealDirs !== undefined &&
    !opts.boundaryRealDirs.some((boundary) => isPathInside(boundary, rootReal, os))
  ) {
    incompleteReasons.push("outside-boundary");
    return finish();
  }

  const visit = async (dirAbsolute: string, dirRel: string, depth: number): Promise<void> => {
    let dirents;
    try {
      dirents = await fs.readdir(dirAbsolute, { withFileTypes: true });
    } catch {
      incompleteReasons.push(`unreadable-dir:${dirRel || "."}`);
      return;
    }
    dirents.sort((left, right) => byCodeUnit(left.name, right.name));

    for (const dirent of dirents) {
      if (capped) {
        return;
      }
      const childAbsolute = path.join(dirAbsolute, dirent.name);
      const rel = dirRel === "" ? dirent.name : `${dirRel}/${dirent.name}`;

      if (dirent.isSymbolicLink()) {
        incompleteReasons.push(`internal-symlink:${rel}`);
      } else if (dirent.isDirectory()) {
        if (
          opts.excludedDirNames?.has(dirent.name) ||
          opts.excludedDirNamesAnyCase?.has(dirent.name.toLowerCase())
        ) {
          continue;
        }
        if (depth + 1 > maxDepth) {
          incompleteReasons.push(`max-depth-exceeded:${rel}`);
          continue;
        }
        if (!(await isDirectoryInside(rootReal, childAbsolute, os))) {
          incompleteReasons.push(`changed-during-read:${rel}`);
          continue;
        }
        await visit(childAbsolute, rel, depth + 1);
      } else if (!dirent.isFile()) {
        incompleteReasons.push(`special-file:${rel}`);
      } else if (
        opts.excludedFileNames?.has(dirent.name) ||
        (depth === 0 && opts.excludedRootFileNames?.has(dirent.name))
      ) {
        continue;
      } else if (entries.length >= maxEntries) {
        incompleteReasons.push(`max-entries-exceeded:${maxEntries}`);
        capped = true;
      } else {
        const hashed = await hashRegularFile(childAbsolute, rel, os, maxBytes - hashedBytes);
        if ("entry" in hashed) {
          entries.push(hashed.entry);
          hashedBytes += hashed.entry.sizeBytes;
        } else if ("overBudget" in hashed) {
          incompleteReasons.push(`max-bytes-exceeded:${maxBytes}`);
          capped = true;
        } else {
          incompleteReasons.push(hashed.reason);
        }
      }
    }
  };

  await visit(rootReal, "", 0);
  return finish();
}

/** Compares two digests; anything missing or incomplete is "unknown", never "equal". */
export function compareTreeDigests(
  a: Pick<TreeDigestResult, "digest" | "complete"> | null | undefined,
  b: Pick<TreeDigestResult, "digest" | "complete"> | null | undefined,
): TreeDigestComparison {
  if (!a?.complete || !b?.complete || !a.digest || !b.digest) {
    return "unknown";
  }
  return a.digest === b.digest ? "equal" : "different";
}

/**
 * Package digest recorded for one instance in a snapshot, preferring the
 * instance's own record over its variant's: members of one variant share only
 * the fast fingerprint and may still differ in content.
 *
 * Returns the verified digest, `null` when the content is explicitly
 * unverified, or `undefined` when no digest was ever recorded (v0.3.0
 * snapshots and fast scans).
 */
export function recordedTreeDigest(
  variant: Pick<SkillVariantDto, "treeDigest" | "contentComplete"> | undefined,
  instance: Pick<SkillInstanceDto, "treeDigest" | "contentComplete"> | undefined,
): string | null | undefined {
  if (instance?.contentComplete === false) {
    return null;
  }
  if (instance?.treeDigest !== undefined) {
    return instance.treeDigest;
  }
  return variant?.contentComplete === false ? null : variant?.treeDigest;
}
