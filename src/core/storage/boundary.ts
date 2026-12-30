import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";

/** Default cap on bytes loaded by one verified read. */
export const DEFAULT_MAX_READ_BYTES = 1024 * 1024;

/** The directories that authorize a read right now. */
export interface BoundarySet {
  /** Approved prefixes as the user approved them. */
  lexical: string[];
  /** The same directories, realpath-resolved when the set was built. */
  real: string[];
}

export type PathVerification =
  | { allowed: true; realPath: string }
  | { allowed: false; reason: "not-found" | "outside-boundary" | "invalid-path" };

export type VerifiedRead =
  | {
      allowed: true;
      realPath: string;
      sizeBytes: number;
      truncated: boolean;
      /** UTF-8 text, cut at `maxBytes` when the file is larger. */
      content: string;
      /** The raw bytes behind `content`. */
      buffer: Buffer;
      /** SHA-256 of the whole file, even beyond `maxBytes`; set only with `hashContent`. */
      sha256?: string;
    }
  | {
      allowed: false;
      reason: "not-found" | "outside-boundary" | "invalid-path" | "not-regular-file";
    };

async function realDirectory(candidate: string): Promise<string | null> {
  try {
    const realPath = await fs.realpath(candidate);
    return (await fs.stat(realPath)).isDirectory() ? realPath : null;
  } catch {
    return null;
  }
}

/**
 * Current real path of an approved root, or null when it authorizes nothing:
 * it is gone, or it now leads somewhere other than the directory the user
 * approved. Without that comparison a link repointed after the approval (say
 * to `/`) would bypass every check made when the root was added.
 */
export async function resolveLiveApprovedRoot(
  record: { path: string; realPath: string },
  os: SupportedOs,
): Promise<string | null> {
  const realPath = await realDirectory(record.path);
  return realPath !== null &&
    normalizePathForId(realPath, os) === normalizePathForId(record.realPath, os)
    ? realPath
    : null;
}

/** Like {@link resolveLiveApprovedRoot}; a project's id hashes its approved real path. */
export async function resolveLiveProject(
  record: { id: string; path: string },
  os: SupportedOs,
): Promise<string | null> {
  const realPath = await realDirectory(record.path);
  return realPath !== null && sha256Hex(normalizePathForId(realPath, os)) === record.id
    ? realPath
    : null;
}

/**
 * Builds the approved boundary from live stores, never from a snapshot. Each
 * directory is re-`stat`ed and re-`realpath`ed per call, so a revoked or
 * missing boundary authorizes nothing.
 *
 * Pass the stored records (`projects`, `approvedRoots`): only they allow
 * noticing that a path now leads somewhere else, which also authorizes
 * nothing. Bare paths are accepted wherever they currently lead, unless a
 * record for the same path is supplied as well.
 */
export async function resolveLiveBoundaries(opts: {
  homeDir: string;
  projectPaths?: readonly string[];
  approvedRootPaths?: readonly string[];
  projects?: readonly { id: string; path: string }[];
  approvedRoots?: readonly { path: string; realPath: string }[];
  /** Whether the home directory itself authorizes access (default true). */
  includeHome?: boolean;
  /** Path comparison rules for the records; defaults to the running platform. */
  os?: SupportedOs;
}): Promise<BoundarySet> {
  const os = opts.os ?? toSupportedOs(process.platform);
  const { projects = [], approvedRoots = [] } = opts;
  const boundaries: BoundarySet = { lexical: [], real: [] };
  const add = (lexical: string, real: string | null): void => {
    if (real !== null) {
      boundaries.lexical.push(lexical);
      boundaries.real.push(real);
    }
  };
  const addUnrecorded = async (
    paths: readonly string[] = [],
    records: readonly { path: string }[],
  ): Promise<void> => {
    const recorded = new Set(records.map((record) => normalizePathForId(record.path, os)));
    for (const candidate of paths) {
      if (!recorded.has(normalizePathForId(candidate, os))) {
        add(candidate, await realDirectory(candidate));
      }
    }
  };

  if (opts.includeHome !== false) {
    add(opts.homeDir, await realDirectory(opts.homeDir));
  }
  await addUnrecorded(opts.projectPaths, projects);
  for (const record of projects) {
    add(record.path, await resolveLiveProject(record, os));
  }
  await addUnrecorded(opts.approvedRootPaths, approvedRoots);
  for (const record of approvedRoots) {
    add(record.path, await resolveLiveApprovedRoot(record, os));
  }
  return boundaries;
}

/**
 * Checks that a path is approved both as written and where it really leads.
 * A lexical escape is refused before the filesystem is touched, so the answer
 * never reveals whether an unapproved path exists.
 */
export async function verifyPathWithinBoundaries(
  lexicalPath: string,
  boundaries: BoundarySet,
  os: SupportedOs,
): Promise<PathVerification> {
  if (lexicalPath.includes("\0") || !pathModuleFor(os).isAbsolute(lexicalPath)) {
    return { allowed: false, reason: "invalid-path" };
  }
  if (!boundaries.lexical.some((boundary) => isPathInside(boundary, lexicalPath, os))) {
    return { allowed: false, reason: "outside-boundary" };
  }
  let realPath: string;
  try {
    realPath = await fs.realpath(lexicalPath);
  } catch {
    return { allowed: false, reason: "not-found" };
  }
  if (!boundaries.real.some((boundary) => isPathInside(boundary, realPath, os))) {
    return { allowed: false, reason: "outside-boundary" };
  }
  return { allowed: true, realPath };
}

/**
 * Reads a regular file, guaranteeing the bytes come from a file that was
 * inside the boundary both before and after it was opened.
 *
 * Path checks alone race with the filesystem, so the open descriptor is what
 * gets verified: after opening, the lexical path must still resolve to the
 * same approved real path, and that path must still be the very file (`dev`,
 * `ino`) behind the descriptor. Any mismatch is refused before a byte is read.
 *
 * The *real* path is opened with O_NOFOLLOW. It has no links left in it, so a
 * SKILL.md that is itself a link to an approved location still works, while a
 * link swapped in after the check fails to open.
 *
 * Unexpected I/O errors (e.g. EACCES) are thrown, not reported as a refusal.
 */
export async function safeOpenReadVerified(
  lexicalPath: string,
  boundaries: BoundarySet,
  os: SupportedOs,
  opts: {
    maxBytes?: number;
    /** Also hash the complete file through the verified descriptor (default false). */
    hashContent?: boolean;
  } = {},
): Promise<VerifiedRead> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_READ_BYTES;
  const before = await verifyPathWithinBoundaries(lexicalPath, boundaries, os);
  if (!before.allowed) {
    return before;
  }

  let handle: fs.FileHandle;
  try {
    // Merely opening a FIFO or device can block or have side effects.
    if (!(await fs.stat(before.realPath)).isFile()) {
      return { allowed: false, reason: "not-regular-file" };
    }
    handle = await openNoFollow(before.realPath);
  } catch (error) {
    return refusalForOpenError(error);
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return { allowed: false, reason: "not-regular-file" };
    }
    const after = await verifyPathWithinBoundaries(lexicalPath, boundaries, os);
    if (!after.allowed) {
      return after;
    }
    if (after.realPath !== before.realPath || !(await isSameFile(handle, after.realPath))) {
      return { allowed: false, reason: "outside-boundary" };
    }
    const buffer = await readUpTo(handle, Math.min(stats.size, maxBytes));
    const truncated = stats.size > maxBytes;
    return {
      allowed: true,
      realPath: after.realPath,
      sizeBytes: stats.size,
      truncated,
      content: buffer.toString("utf8"),
      buffer,
      ...(opts.hashContent === true
        ? { sha256: truncated ? await hashWholeFile(handle) : sha256Of(buffer) }
        : {}),
    };
  } finally {
    await handle.close();
  }
}

async function openNoFollow(realPath: string): Promise<fs.FileHandle> {
  // Neither flag exists on Windows, where the identity check does the work.
  // O_NONBLOCK keeps a FIFO swapped in after the stat from hanging the open.
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  return fs.open(realPath, flags);
}

function refusalForOpenError(error: unknown): VerifiedRead {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return { allowed: false, reason: "not-found" };
  }
  if (code === "ELOOP") {
    return { allowed: false, reason: "outside-boundary" };
  }
  throw error;
}

/**
 * Whether `realPath` currently names the file behind `handle`. Both sides are
 * read with fstat because path-based and handle-based stat are not guaranteed
 * to report the same `dev` on Windows; bigint keeps 64-bit inodes exact.
 */
async function isSameFile(handle: fs.FileHandle, realPath: string): Promise<boolean> {
  let probe: fs.FileHandle;
  try {
    probe = await openNoFollow(realPath);
  } catch {
    return false;
  }
  try {
    const [opened, current] = await Promise.all([
      handle.stat({ bigint: true }),
      probe.stat({ bigint: true }),
    ]);
    return opened.dev === current.dev && opened.ino === current.ino;
  } finally {
    await probe.close();
  }
}

function sha256Of(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Streams from offset 0 whatever was read before; the handle stays open. */
async function hashWholeFile(handle: fs.FileHandle): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function readUpTo(handle: fs.FileHandle, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
    if (bytesRead === 0) {
      break;
    }
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

export type UnsafeRelativePathReason =
  | "empty"
  | "nul-byte"
  | "absolute"
  | "traversal"
  | "reserved-name"
  | "trailing-dot-or-space"
  | "invalid-character";

export type RelativePathCheck =
  { allowed: true } | { allowed: false; reason: UnsafeRelativePathReason };

/** Device names Windows resolves in every directory, with any extension. */
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i;

/**
 * Validates a relative path from untrusted metadata before it is joined onto
 * a directory. Nothing is rewritten: an unsafe path is refused with a reason.
 *
 * Portability rules apply on every OS, because a package accepted on one
 * machine may later be installed on Windows. That includes treating `\` as a
 * separator. `os` only adds the characters Windows forbids in names (`:` would
 * address an NTFS alternate data stream), which are ordinary elsewhere.
 */
export function checkSafeRelativePath(relPath: string, os: SupportedOs): RelativePathCheck {
  if (relPath.includes("\0")) {
    return { allowed: false, reason: "nul-byte" };
  }
  // A leading separator covers POSIX absolute, UNC and \\?\ device paths; the
  // drive check includes drive-relative forms such as "C:file".
  if (/^(?:[\\/]|[a-z]:)/i.test(relPath)) {
    return { allowed: false, reason: "absolute" };
  }
  for (const segment of relPath.split(/[\\/]/)) {
    const reason = unsafeSegmentReason(segment, os);
    if (reason !== null) {
      return { allowed: false, reason };
    }
  }
  return { allowed: true };
}

function unsafeSegmentReason(segment: string, os: SupportedOs): UnsafeRelativePathReason | null {
  if (segment === "") {
    return "empty";
  }
  if (segment === "..") {
    return "traversal";
  }
  // Windows drops these silently, so "x." would alias "x" and ".. " is "..".
  if (/[. ]$/.test(segment)) {
    return "trailing-dot-or-space";
  }
  const [stem = ""] = segment.split(".");
  if (WINDOWS_RESERVED_NAME.test(stem.trimEnd())) {
    return "reserved-name";
  }
  if (os === "win32" && [...segment].some((char) => '<>:"|?*'.includes(char) || char < " ")) {
    return "invalid-character";
  }
  return null;
}
