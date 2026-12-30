import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  CATALOG_EXCLUDED_DIR_NAMES,
  CATALOG_EXCLUDED_FILE_NAMES,
  CATALOG_EXCLUDED_ROOT_FILE_NAMES,
  CATALOG_REJECTED_DIR_NAMES,
  DEFAULT_MAX_CATALOG_BYTES,
  DEFAULT_MAX_CATALOG_ENTRIES,
  type CatalogRevisionManifestDto,
} from "../../shared/contracts/catalog.js";
import type { TreeDigestManifestEntry } from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { computeTreeDigest, serializeTreeDigestManifest } from "../identity/tree-digest.js";
import { isPathInside } from "../paths.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { checkSafeRelativePath } from "../storage/boundary.js";

export type ObjectStoreErrorCode =
  | "invalid-digest"
  | "object-missing"
  | "object-corrupt"
  | "manifest-missing"
  | "manifest-corrupt"
  | "manifest-invalid"
  /** Something is stored there but could not be read, so nothing is known about it. */
  | "unreadable"
  | "rejected-directory"
  | "incomplete-package"
  | "unportable-package"
  | "missing-skill-md"
  | "changed-during-import";

export class ObjectStoreError extends Error {
  constructor(
    readonly code: ObjectStoreErrorCode,
    message: string,
    /** One line per cause when a whole package was refused. */
    readonly reasons: readonly string[] = [],
  ) {
    super(message);
    this.name = "ObjectStoreError";
  }
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SHARD_PATTERN = /^[0-9a-f]{2}$/;
const MANIFEST_SUFFIX = ".json";
const SKILL_MD = "SKILL.md";

// Never follows a link swapped in for a file and never blocks on a FIFO.
// Windows defines neither flag.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Stored files are read-only where the mode does not also block replacing or deleting them. */
const STORED_FILE_OPTIONS: { mode?: number } = process.platform === "win32" ? {} : { mode: 0o444 };

/** Whether a string is a lowercase SHA-256 hex digest, and so safe in a file name. */
export function isValidDigest(digest: string): boolean {
  return DIGEST_PATTERN.test(digest);
}

function assertDigest(digest: string): void {
  if (!isValidDigest(digest)) {
    throw new ObjectStoreError("invalid-digest", `not a SHA-256 digest: ${JSON.stringify(digest)}`);
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `\` separates paths on Windows but is an ordinary character in a POSIX name. */
function unsafePathReason(entryPath: string): string | null {
  if (entryPath.includes("\\")) {
    return "backslash";
  }
  const check = checkSafeRelativePath(entryPath, "win32");
  return check.allowed ? null : check.reason;
}

const manifestSchema = z.strictObject({
  formatVersion: z.literal(1),
  algorithm: z.literal("sha256"),
  entries: z.array(
    z.strictObject({
      path: z.string().refine((value) => unsafePathReason(value) === null, "unsafe path"),
      type: z.literal("file"),
      sizeBytes: z.number().int().nonnegative(),
      digest: z.string().regex(DIGEST_PATTERN),
      executable: z.boolean(),
    }),
  ),
});

type ManifestParse =
  { ok: true; entries: TreeDigestManifestEntry[] } | { ok: false; reason: string };

function parseManifest(serialized: string): ManifestParse {
  let json: unknown;
  try {
    json = JSON.parse(serialized);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return { ok: false, reason: `${issue?.path.join(".") || "manifest"}: ${issue?.message}` };
  }
  return { ok: true, entries: parsed.data.entries };
}

type StoredFile =
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
  | { status: "present"; bytes: Buffer };

async function readStoredFile(filePath: string): Promise<StoredFile> {
  try {
    // Checked by path as well: Windows has no O_NOFOLLOW.
    if (!(await fs.lstat(filePath)).isFile()) {
      return { status: "unreadable", reason: "not a regular file" };
    }
    const handle = await fs.open(filePath, READ_FLAGS);
    try {
      if (!(await handle.stat()).isFile()) {
        return { status: "unreadable", reason: "not a regular file" };
      }
      return { status: "present", bytes: await handle.readFile() };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === "ENOENT"
      ? { status: "missing" }
      : { status: "unreadable", reason: code ?? message };
  }
}

async function readdirOrEmpty(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/** What is stored under a digest, whether or not it still matches it. */
export type ObjectInspection =
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
  | { status: "present"; sizeBytes: number; actualDigest: string };

/** `manifest` is null when the stored text is no valid v1 manifest, for `invalidReason`. */
export type ManifestInspection =
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
  | {
      status: "present";
      actualDigest: string;
      manifest: CatalogRevisionManifestDto | null;
      invalidReason: string | null;
    };

export interface StoreDirectoryPackageOptions {
  /** Defaults to `DEFAULT_MAX_CATALOG_BYTES`. */
  maxBytes?: number;
  /** Defaults to `DEFAULT_MAX_CATALOG_ENTRIES`. */
  maxEntries?: number;
  /** Decides executable and path semantics; defaults to the running platform. */
  os?: SupportedOs;
  /** Realpath'd directories the package must live inside, when supplied. */
  boundaryRealDirs?: readonly string[];
  /** Files to record as executable although the disk, on Windows, cannot say so. */
  executablePaths?: ReadonlySet<string>;
}

export interface StoredPackage {
  treeDigest: string;
  entries: TreeDigestManifestEntry[];
  totalBytes: number;
  fileCount: number;
  /** SHA-256 of the raw SKILL.md bytes. */
  skillMdHash: string;
  riskFlags: PackageRiskFlags;
  /** Files whose content was new to the store. */
  storedObjectCount: number;
  /** Files whose content was already stored, including duplicates within the package. */
  reusedObjectCount: number;
  /** One row per distinct blob, for the caller to record in `object_refs`. */
  objectRefs: { blobDigest: string; sizeBytes: number }[];
}

/**
 * Content-addressed, write-once store for file contents and revision
 * manifests:
 *
 *   <objectsDir>/<first two hex digits>/<sha-256>
 *   <manifestsDir>/<tree digest>.json
 *
 * A file already in place is verified and reused, never written again. If it
 * does not match its digest the call fails and the file is left as evidence.
 * Everything handed out by a read has been verified against its digest.
 *
 * The store knows nothing about the database. Callers write here first and
 * commit rows afterwards, so a crash in between leaves orphans, never a row
 * pointing at missing content.
 */
export class ObjectStore {
  private readonly objectsDir: string;
  private readonly manifestsDir: string;

  /** Pass `catalogObjectsDir` and `catalogManifestsDir` of an `AppContext`. */
  constructor(dirs: { objectsDir: string; manifestsDir: string }) {
    this.objectsDir = dirs.objectsDir;
    this.manifestsDir = dirs.manifestsDir;
  }

  objectPath(digest: string): string {
    assertDigest(digest);
    return path.join(this.objectsDir, digest.slice(0, 2), digest);
  }

  manifestPath(treeDigest: string): string {
    assertDigest(treeDigest);
    return path.join(this.manifestsDir, `${treeDigest}${MANIFEST_SUFFIX}`);
  }

  async writeObject(
    bytes: Buffer,
  ): Promise<{ digest: string; sizeBytes: number; reused: boolean }> {
    const digest = sha256(bytes);
    const reused = await writeOnce(this.objectPath(digest), bytes, "object-corrupt");
    return { digest, sizeBytes: bytes.length, reused };
  }

  async writeManifest(
    entries: readonly TreeDigestManifestEntry[],
  ): Promise<{ treeDigest: string; serialized: string; reused: boolean }> {
    const serialized = serializeTreeDigestManifest(entries);
    // Never store what `readManifest` would refuse to return.
    const parsed = parseManifest(serialized);
    if (!parsed.ok) {
      throw new ObjectStoreError("manifest-invalid", `refusing to store: ${parsed.reason}`);
    }
    const bytes = Buffer.from(serialized, "utf8");
    const treeDigest = sha256(bytes);
    const reused = await writeOnce(this.manifestPath(treeDigest), bytes, "manifest-corrupt");
    return { treeDigest, serialized, reused };
  }

  /** Verified content; `expectedSizeBytes` also checks the size recorded elsewhere. */
  async readObject(digest: string, expectedSizeBytes?: number): Promise<Buffer> {
    const stored = await readStoredFile(this.objectPath(digest));
    if (stored.status === "missing") {
      throw new ObjectStoreError("object-missing", `object ${digest} is not in the store`);
    }
    if (stored.status === "unreadable") {
      throw new ObjectStoreError("unreadable", `cannot read object ${digest}: ${stored.reason}`);
    }
    const { bytes } = stored;
    if (expectedSizeBytes !== undefined && bytes.length !== expectedSizeBytes) {
      throw new ObjectStoreError(
        "object-corrupt",
        `object ${digest} has ${bytes.length} bytes instead of ${expectedSizeBytes}`,
      );
    }
    if (sha256(bytes) !== digest) {
      throw new ObjectStoreError(
        "object-corrupt",
        `the content of object ${digest} does not match its digest`,
      );
    }
    return bytes;
  }

  async readManifest(treeDigest: string): Promise<CatalogRevisionManifestDto> {
    const found = await this.inspectManifest(treeDigest);
    if (found.status === "missing") {
      throw new ObjectStoreError("manifest-missing", `manifest ${treeDigest} is not in the store`);
    }
    if (found.status === "unreadable") {
      throw new ObjectStoreError(
        "unreadable",
        `cannot read manifest ${treeDigest}: ${found.reason}`,
      );
    }
    if (found.actualDigest !== treeDigest) {
      throw new ObjectStoreError(
        "manifest-corrupt",
        `the content of manifest ${treeDigest} does not match its digest`,
      );
    }
    if (found.manifest === null) {
      throw new ObjectStoreError(
        "manifest-invalid",
        `manifest ${treeDigest} is not a valid v1 manifest: ${found.invalidReason}`,
      );
    }
    return found.manifest;
  }

  async inspectObject(digest: string): Promise<ObjectInspection> {
    const stored = await readStoredFile(this.objectPath(digest));
    return stored.status === "present"
      ? {
          status: "present",
          sizeBytes: stored.bytes.length,
          actualDigest: sha256(stored.bytes),
        }
      : stored;
  }

  async inspectManifest(treeDigest: string): Promise<ManifestInspection> {
    const stored = await readStoredFile(this.manifestPath(treeDigest));
    if (stored.status !== "present") {
      return stored;
    }
    const parsed = parseManifest(stored.bytes.toString("utf8"));
    return {
      status: "present",
      actualDigest: sha256(stored.bytes),
      manifest: parsed.ok
        ? { formatVersion: 1, algorithm: "sha256", treeDigest, entries: parsed.entries }
        : null,
      invalidReason: parsed.ok ? null : parsed.reason,
    };
  }

  /** Sorted digests of everything stored; interrupted temp files are not listed. */
  async listObjectDigests(): Promise<string[]> {
    const digests: string[] = [];
    for (const shard of await readdirOrEmpty(this.objectsDir)) {
      if (shard.isDirectory() && SHARD_PATTERN.test(shard.name)) {
        for (const { name } of await readdirOrEmpty(path.join(this.objectsDir, shard.name))) {
          if (isValidDigest(name) && name.startsWith(shard.name)) {
            digests.push(name);
          }
        }
      }
    }
    return digests.sort();
  }

  /** Sorted tree digests of every stored manifest. */
  async listManifestDigests(): Promise<string[]> {
    return (await readdirOrEmpty(this.manifestsDir))
      .filter(({ name }) => name.endsWith(MANIFEST_SUFFIX))
      .map(({ name }) => name.slice(0, -MANIFEST_SUFFIX.length))
      .filter(isValidDigest)
      .sort();
  }

  /**
   * Copies a skill directory into the store: every file, then the manifest.
   * The package is checked as a whole before anything is written, and each
   * file must still have the content that was checked when it is copied.
   *
   * Does not touch the database: once this resolves everything is durable and
   * the caller may commit its rows. If it rejects midway, blobs already
   * written stay behind as harmless orphans.
   */
  async storeDirectoryPackage(
    rootDir: string,
    opts: StoreDirectoryPackageOptions = {},
  ): Promise<StoredPackage> {
    const os = opts.os ?? toSupportedOs(process.platform);
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES;
    const maxEntries = opts.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;

    // Resolved once, so that every step below looks at the same directory.
    const rootReal = await fs.realpath(rootDir).catch(() => {
      throw incompletePackage(["unreadable-dir:."]);
    });
    if (opts.boundaryRealDirs?.some((dir) => isPathInside(dir, rootReal, os)) === false) {
      throw incompletePackage(["outside-boundary"]);
    }
    const rejected = await findRejectedDirectories(rootReal);
    if (rejected.length > 0) {
      throw new ObjectStoreError(
        "rejected-directory",
        `the package contains directories that must not be imported: ${rejected.join(", ")}`,
        rejected,
      );
    }
    const result = await computeTreeDigest(rootReal, {
      excludedDirNames: CATALOG_EXCLUDED_DIR_NAMES,
      excludedFileNames: CATALOG_EXCLUDED_FILE_NAMES,
      excludedRootFileNames: CATALOG_EXCLUDED_ROOT_FILE_NAMES,
      maxBytes,
      maxEntries,
      os,
      ...(opts.boundaryRealDirs === undefined ? {} : { boundaryRealDirs: opts.boundaryRealDirs }),
    });
    if (!result.complete || result.digest === null) {
      throw incompletePackage(result.incompleteReasons);
    }
    const entries = result.entries.map((entry) =>
      opts.executablePaths?.has(entry.path) ? { ...entry, executable: true } : entry,
    );
    const portability = checkPackagePortability(entries, { maxBytes, maxEntries });
    if (!portability.portable) {
      const reasons = portability.issues.map(({ message }) => message);
      throw new ObjectStoreError(
        "unportable-package",
        `the package cannot be stored portably: ${summarize(reasons)}`,
        reasons,
      );
    }
    const skillMd = entries.find((entry) => entry.path === SKILL_MD);
    if (skillMd === undefined) {
      throw new ObjectStoreError("missing-skill-md", `the package has no ${SKILL_MD}`);
    }

    let storedObjectCount = 0;
    const blobSizes = new Map<string, number>();
    for (const entry of entries) {
      const { reused } = await this.writeObject(await readPackageFile(rootReal, entry));
      storedObjectCount += reused ? 0 : 1;
      blobSizes.set(entry.digest, entry.sizeBytes);
    }
    const { treeDigest } = await this.writeManifest(entries);
    // With a bit that the disk does not have, the digests differ as they should.
    const isAsOnDisk = entries.every((entry, index) => entry === result.entries[index]);
    if (isAsOnDisk && treeDigest !== result.digest) {
      throw new ObjectStoreError(
        "manifest-corrupt",
        `stored manifest ${treeDigest} does not describe package ${result.digest}`,
      );
    }
    return {
      treeDigest,
      entries,
      totalBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
      fileCount: entries.length,
      skillMdHash: skillMd.digest,
      riskFlags: detectRiskFlags(entries),
      storedObjectCount,
      reusedObjectCount: entries.length - storedObjectCount,
      objectRefs: [...blobSizes].map(([blobDigest, sizeBytes]) => ({ blobDigest, sizeBytes })),
    };
  }
}

/** Resolves to whether identical content was already in place. */
async function writeOnce(
  filePath: string,
  bytes: Buffer,
  corruptCode: "object-corrupt" | "manifest-corrupt",
): Promise<boolean> {
  const existing = await readStoredFile(filePath);
  if (existing.status === "unreadable") {
    throw new ObjectStoreError("unreadable", `cannot verify ${filePath}: ${existing.reason}`);
  }
  if (existing.status === "present") {
    // Equal bytes imply an equal size and digest.
    if (!existing.bytes.equals(bytes)) {
      throw new ObjectStoreError(
        corruptCode,
        `${filePath} exists but does not match its digest; it was left untouched`,
      );
    }
    return true;
  }
  try {
    await writeFileAtomic(filePath, bytes, STORED_FILE_OPTIONS);
    return false;
  } catch (error) {
    // Windows may refuse the rename when another writer stored it first.
    const stored = await readStoredFile(filePath);
    if (stored.status === "present" && stored.bytes.equals(bytes)) {
      return true;
    }
    throw error;
  }
}

/**
 * Reads one file of a package that was already hashed. Only the last path
 * component is protected against links, but content that arrives through a
 * swapped parent directory cannot match the manifest either.
 */
async function readPackageFile(rootReal: string, entry: TreeDigestManifestEntry): Promise<Buffer> {
  const changed = (detail: string) =>
    new ObjectStoreError(
      "changed-during-import",
      `${entry.path} changed while the package was being imported: ${detail}`,
    );
  let bytes: Buffer;
  try {
    const handle = await fs.open(path.join(rootReal, ...entry.path.split("/")), READ_FLAGS);
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size !== entry.sizeBytes) {
        throw changed("it is not the file that was checked");
      }
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ObjectStoreError) {
      throw error;
    }
    throw changed((error as NodeJS.ErrnoException).code ?? String(error));
  }
  if (bytes.length !== entry.sizeBytes || sha256(bytes) !== entry.digest) {
    throw changed("its content differs");
  }
  return bytes;
}

function summarize(reasons: readonly string[]): string {
  const shown = reasons.slice(0, 5).join("; ");
  return reasons.length > 5 ? `${shown}; and ${reasons.length - 5} more` : shown;
}

function incompletePackage(reasons: readonly string[]): ObjectStoreError {
  return new ObjectStoreError(
    "incomplete-package",
    `the package cannot be captured completely: ${summarize(reasons)}`,
    reasons,
  );
}

export interface PackagePortabilityIssue {
  code:
    | "unsafe-path"
    | "path-collision"
    | "rejected-directory"
    | "max-bytes-exceeded"
    | "max-entries-exceeded";
  /** The offending entry, or null for a problem of the whole package. */
  path: string | null;
  message: string;
}

export interface PackagePortabilityCheck {
  portable: boolean;
  issues: PackagePortabilityIssue[];
}

/**
 * Checks that a package can be written out on every supported OS, wherever it
 * was imported. Collisions are looked for at each directory level too:
 * `Docs/a` and `docs/b` merge into one directory on a case-insensitive disk,
 * and the result would no longer match its digest.
 */
export function checkPackagePortability(
  entries: readonly Pick<TreeDigestManifestEntry, "path" | "sizeBytes">[],
  opts: { maxBytes?: number; maxEntries?: number } = {},
): PackagePortabilityCheck {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const issues: PackagePortabilityIssue[] = [];

  if (entries.length > maxEntries) {
    issues.push({
      code: "max-entries-exceeded",
      path: null,
      message: `${entries.length} files exceed the limit of ${maxEntries}`,
    });
  }
  const totalBytes = entries.reduce((total, entry) => total + entry.sizeBytes, 0);
  if (totalBytes > maxBytes) {
    issues.push({
      code: "max-bytes-exceeded",
      path: null,
      message: `${totalBytes} bytes exceed the limit of ${maxBytes}`,
    });
  }

  /** Folded path of every file and directory -> the first spelling seen. */
  const seen = new Map<string, { spelling: string; isFile: boolean }>();
  for (const { path: entryPath } of entries) {
    const unsafe = unsafePathReason(entryPath);
    if (unsafe !== null) {
      issues.push({
        code: "unsafe-path",
        path: entryPath,
        message: `unsafe path (${unsafe}): ${entryPath}`,
      });
    }
    const segments = entryPath.split("/");
    if (segments.some(isRejectedDirName)) {
      issues.push({
        code: "rejected-directory",
        path: entryPath,
        message: `path inside a directory that must not be imported: ${entryPath}`,
      });
    }
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const spelling = segments.slice(0, depth).join("/");
      const isFile = depth === segments.length;
      const folded = spelling.normalize("NFC").toLowerCase();
      const first = seen.get(folded);
      if (first === undefined) {
        seen.set(folded, { spelling, isFile });
      } else if (first.spelling !== spelling || first.isFile || isFile) {
        issues.push({
          code: "path-collision",
          path: entryPath,
          message: `${spelling} collides with ${first.spelling}`,
        });
        break;
      }
    }
  }
  return { portable: issues.length === 0, issues };
}

/** Case-insensitive, because `.GIT` is a repository too on a case-insensitive disk. */
function isRejectedDirName(name: string): boolean {
  return CATALOG_REJECTED_DIR_NAMES.has(name.toLowerCase());
}

export interface PackageRiskFlags {
  hasScripts: boolean;
  hasHooks: boolean;
  hasMcpConfig: boolean;
}

const MCP_CONFIG_FILE_NAMES: ReadonlySet<string> = new Set([
  "mcp.json",
  ".mcp.json",
  "mcp-config.json",
  "mcp_config.json",
]);

/** Marks content worth a closer look before a skill is trusted. Goes by names only. */
export function detectRiskFlags(
  entries: readonly Pick<TreeDigestManifestEntry, "path">[],
): PackageRiskFlags {
  const paths = entries.map((entry) => entry.path.toLowerCase());
  return {
    hasScripts: paths.some((entryPath) => entryPath.startsWith("scripts/")),
    hasHooks: paths.some((entryPath) => entryPath.startsWith("hooks/")),
    hasMcpConfig: paths.some((entryPath) => {
      const segments = entryPath.split("/");
      const fileName = segments.pop() ?? "";
      return MCP_CONFIG_FILE_NAMES.has(fileName) || segments.includes("mcp");
    }),
  };
}

/** Directories a package must not contain; see `findDirectoriesNamed`. */
export function findRejectedDirectories(rootDir: string): Promise<string[]> {
  return findDirectoriesNamed(rootDir, isRejectedDirName);
}

/**
 * Posix relative paths of the directories whose name matches, sorted. Neither
 * they nor the caches that the catalog excludes everywhere are entered. Links
 * are never followed, and unreadable directories are skipped because
 * `computeTreeDigest` already reports them.
 */
export async function findDirectoriesNamed(
  rootDir: string,
  matches: (name: string) => boolean,
): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dirAbsolute: string, dirRel: string): Promise<void> => {
    const names = await fs.readdir(dirAbsolute).catch(() => []);
    for (const name of names) {
      const childAbsolute = path.join(dirAbsolute, name);
      const stats = await fs.lstat(childAbsolute).catch(() => null);
      if (!stats?.isDirectory() || CATALOG_EXCLUDED_DIR_NAMES.has(name)) {
        continue;
      }
      const rel = dirRel === "" ? name : `${dirRel}/${name}`;
      if (matches(name)) {
        found.push(rel);
      } else {
        await visit(childAbsolute, rel);
      }
    }
  };
  await visit(rootDir, "");
  return found.sort();
}
