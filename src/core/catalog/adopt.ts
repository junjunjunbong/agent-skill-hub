import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  CATALOG_EXCLUDED_DIR_NAMES,
  CATALOG_EXCLUDED_FILE_NAMES,
  CATALOG_EXCLUDED_ROOT_FILE_NAMES,
  CATALOG_REJECTED_DIR_NAMES,
  DEFAULT_MAX_CATALOG_BYTES,
  DEFAULT_MAX_CATALOG_ENTRIES,
  type CatalogImportResult,
  type CatalogRevisionDto,
  type CatalogRevisionManifestDto,
  type CatalogSkillDto,
  type CatalogSourceDto,
  type CatalogSourceKind,
  type CatalogTrustState,
} from "../../shared/contracts/catalog.js";
import type { TreeDigestManifestEntry, TreeDigestResult } from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import {
  computeTreeDigest,
  DEFAULT_MAX_DIGEST_DEPTH,
  serializeTreeDigestManifest,
  type ComputeTreeDigestOptions,
} from "../identity/tree-digest.js";
import { isPathInside } from "../paths.js";
import { parseSkillMd, readSkillMd } from "../scanner/skill-md.js";
import type { AppContext } from "../storage/app-context.js";
import { syncDirectory } from "../storage/atomic.js";
import { checkSafeRelativePath } from "../storage/boundary.js";
import type { CatalogDatabase } from "./db.js";
// The two modules use each other, so neither may do so while it is loaded.
import { CATALOG_DIGEST_EXCLUSIONS, isRuntimeDirName } from "./drift.js";
import {
  checkPackagePortability,
  type ObjectStore,
  type PackageRiskFlags,
  type StoredPackage,
} from "./object-store.js";
import { CatalogStoreError, type CatalogStore } from "./store.js";

export type CatalogAdoptErrorCode =
  | "source-not-found"
  | "source-not-directory"
  | "source-overlaps-catalog"
  | "outside-boundary"
  | "rejected-directory"
  | "internal-symlink"
  | "special-file"
  | "unreadable"
  | "max-bytes-exceeded"
  | "max-entries-exceeded"
  | "max-depth-exceeded"
  | "changed-during-import"
  | "unportable-package"
  | "destination-invalid"
  | "destination-exists"
  | "digest-mismatch";

export class CatalogAdoptError extends Error {
  constructor(
    readonly code: CatalogAdoptErrorCode,
    message: string,
    /** Posix path inside the package, when one entry is to blame. */
    readonly entryPath: string | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CatalogAdoptError";
  }
}

export const MAX_SLUG_CHARS = 80;
export const MAX_LABEL_CHARS = 200;
export const MAX_NOTE_CHARS = 1_000;
export const DEFAULT_STAGING_MAX_AGE_MS = 60 * 60 * 1000;

const FALLBACK_SLUG = "skill";
const COPY_CHUNK_BYTES = 64 * 1024;
const IS_POSIX = process.platform !== "win32";

// Never follows a link swapped in for a file and never blocks on a FIFO.
// Windows defines neither flag.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Cuts at a code point, so that no half of a surrogate pair is left. */
function truncate(text: string, maxChars: number): string {
  let result = "";
  for (const char of text) {
    if (result.length + char.length > maxChars) {
      break;
    }
    result += char;
  }
  return result;
}

/**
 * A readable name for one skill, from untrusted text: a single path segment
 * that is valid on every OS. Letters of any script are kept.
 */
export function sanitizeSlug(name: string): string {
  const cleaned = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+/, "");
  const slug = truncate(cleaned, MAX_SLUG_CHARS).replace(/[-.]+$/, "");
  return checkSafeRelativePath(slug, "win32").allowed ? slug : FALLBACK_SLUG;
}

/**
 * Makes untrusted text safe to show on one line: line breaks and tabs become
 * spaces, and other control characters and everything that reorders text are
 * removed.
 */
export function stripControlChars(text: string, maxChars = MAX_LABEL_CHARS): string {
  const cleaned = text
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
    .trim();
  return truncate(cleaned, maxChars).trimEnd();
}

export interface StageDirectoryOptions {
  /** Realpath'd directories the source must live inside. */
  boundaryRealDirs: readonly string[];
  os?: SupportedOs;
  /** Defaults to `DEFAULT_MAX_CATALOG_BYTES`. */
  maxBytes?: number;
  /** Defaults to `DEFAULT_MAX_CATALOG_ENTRIES`. */
  maxEntries?: number;
  /** Directory levels below the source; defaults to the limit of the digest. */
  maxDepth?: number;
  /**
   * Leaves out the environments that an installed skill created when it was used
   * and names them in `skippedDirs`. By default they are refused like `.git`,
   * which always is.
   */
  skipRuntimeDirs?: boolean;
}

export interface StagedDirectory {
  sourceReal: string;
  fileCount: number;
  totalBytes: number;
  /** Posix paths, sorted; always empty without `skipRuntimeDirs`. */
  skippedDirs: string[];
}

function errnoOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown error";
}

function isSameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Copies a skill directory, which it only ever reads, into `stagingDir`. That
 * directory must exist and be empty; the caller creates a unique one and
 * ALWAYS removes it afterwards, because a failure leaves a partial copy.
 *
 * Refuses rather than omits: apart from the regenerable files that the catalog
 * excludes everywhere, and from what `skipRuntimeDirs` asks for, whatever cannot
 * be copied faithfully fails the whole copy. Every file is read through one
 * descriptor that is checked before and after, so a package that is being edited
 * is noticed and not mixed up.
 */
export async function stageDirectoryCopy(
  sourceLexicalPath: string,
  stagingDir: string,
  opts: StageDirectoryOptions,
): Promise<StagedDirectory> {
  const os = opts.os ?? toSupportedOs(process.platform);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DIGEST_DEPTH;

  const sourceReal = await fs.realpath(sourceLexicalPath).catch((error: unknown) => {
    throw new CatalogAdoptError(
      "source-not-found",
      `cannot resolve ${sourceLexicalPath} (${errnoOf(error)})`,
    );
  });
  if (!opts.boundaryRealDirs.some((dir) => isPathInside(dir, sourceReal, os))) {
    throw new CatalogAdoptError(
      "outside-boundary",
      `${sourceLexicalPath} leads outside every approved directory`,
    );
  }
  const stagingReal = await fs.realpath(stagingDir);
  if (isPathInside(sourceReal, stagingReal, os) || isPathInside(stagingReal, sourceReal, os)) {
    throw new CatalogAdoptError(
      "source-overlaps-catalog",
      `${sourceLexicalPath} overlaps the staging area of the catalog`,
    );
  }

  let fileCount = 0;
  let totalBytes = 0;
  const skippedDirs: string[] = [];

  const changed = (rel: string, detail: string) =>
    new CatalogAdoptError(
      "changed-during-import",
      `${rel || "the directory"} changed while it was being copied: ${detail}`,
      rel || null,
    );
  const tooLarge = (rel: string) =>
    new CatalogAdoptError(
      "max-bytes-exceeded",
      `the package is larger than ${maxBytes} bytes (at ${rel})`,
      rel,
    );
  const lstatEntry = (absolute: string, rel: string): Promise<BigIntStats> =>
    fs.lstat(absolute, { bigint: true }).catch((error: unknown) => {
      const code = errnoOf(error);
      throw code === "ENOENT"
        ? changed(rel, "it is gone")
        : new CatalogAdoptError(
            "unreadable",
            `cannot inspect ${rel || "the directory"} (${code})`,
            rel || null,
          );
    });

  const isStillInside = async (absolute: string): Promise<boolean> => {
    const real = await fs.realpath(absolute).catch(() => null);
    return real !== null && (real === absolute || isPathInside(sourceReal, real, os));
  };

  const copyFile = async (absolute: string, rel: string, listed: BigIntStats): Promise<void> => {
    let source: fs.FileHandle;
    try {
      source = await fs.open(absolute, READ_FLAGS);
    } catch (error) {
      const code = errnoOf(error);
      throw code === "ELOOP" || code === "ENOENT"
        ? changed(rel, "it is no longer the file that was listed")
        : new CatalogAdoptError("unreadable", `cannot read ${rel} (${code})`, rel);
    }
    try {
      const before = await source.stat({ bigint: true });
      if (!before.isFile()) {
        throw new CatalogAdoptError("special-file", `${rel} is not a regular file`, rel);
      }
      // O_NOFOLLOW only covers the last component. A parent directory swapped
      // for a link shows in where the path leads now, and in the file itself.
      if (
        !(await isStillInside(absolute)) ||
        // Windows may report another device by path than by handle.
        (IS_POSIX && !isSameEntry(before, listed))
      ) {
        throw changed(rel, "it is no longer the file that was listed");
      }
      if (Number(before.size) > maxBytes - totalBytes) {
        throw tooLarge(rel);
      }
      const executable = IS_POSIX && (before.mode & 0o111n) !== 0n;
      const target = await fs.open(
        path.join(stagingReal, ...rel.split("/")),
        "wx",
        executable ? 0o755 : 0o644,
      );
      let copied = 0;
      try {
        const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
          if (bytesRead === 0) {
            break;
          }
          copied += bytesRead;
          if (totalBytes + copied > maxBytes) {
            // It grew after the check above.
            throw tooLarge(rel);
          }
          await target.writeFile(buffer.subarray(0, bytesRead));
        }
      } finally {
        await target.close();
      }
      const after = await source.stat({ bigint: true });
      if (
        BigInt(copied) !== after.size ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        !isSameEntry(before, after)
      ) {
        throw changed(rel, "it was written to");
      }
      totalBytes += copied;
    } finally {
      await source.close();
    }
  };

  /** `listed` is the directory as its parent saw it, before it was entered. */
  const copyDirectory = async (
    absolute: string,
    rel: string,
    depth: number,
    listed: BigIntStats,
  ): Promise<void> => {
    const names = await fs.readdir(absolute).catch((error: unknown) => {
      throw new CatalogAdoptError(
        "unreadable",
        `cannot list ${rel || "the directory"} (${errnoOf(error)})`,
        rel || null,
      );
    });
    for (const name of names.sort()) {
      const childAbsolute = path.join(absolute, name);
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const stats = await lstatEntry(childAbsolute, childRel);
      // The order matters: a link or a special file is refused whatever its
      // name, exactly as the digest of the same directory would report it.
      if (stats.isSymbolicLink()) {
        throw new CatalogAdoptError(
          "internal-symlink",
          `${childRel} is a symbolic link; a package must contain its files itself`,
          childRel,
        );
      }
      if (stats.isDirectory()) {
        if (CATALOG_EXCLUDED_DIR_NAMES.has(name)) {
          continue;
        }
        if (opts.skipRuntimeDirs === true && isRuntimeDirName(name)) {
          skippedDirs.push(childRel);
          continue;
        }
        if (CATALOG_REJECTED_DIR_NAMES.has(name.toLowerCase())) {
          throw new CatalogAdoptError(
            "rejected-directory",
            `the package contains a directory that must not be imported: ${childRel}`,
            childRel,
          );
        }
        if (depth + 1 > maxDepth) {
          throw new CatalogAdoptError(
            "max-depth-exceeded",
            `${childRel} is nested more than ${maxDepth} levels deep`,
            childRel,
          );
        }
        if (!(await isStillInside(childAbsolute))) {
          throw changed(childRel, "it is no longer the directory that was listed");
        }
        await fs.mkdir(path.join(stagingReal, ...childRel.split("/")));
        await copyDirectory(childAbsolute, childRel, depth + 1, stats);
        continue;
      }
      if (!stats.isFile()) {
        throw new CatalogAdoptError("special-file", `${childRel} is not a regular file`, childRel);
      }
      if (
        CATALOG_EXCLUDED_FILE_NAMES.has(name) ||
        (depth === 0 && CATALOG_EXCLUDED_ROOT_FILE_NAMES.has(name))
      ) {
        continue;
      }
      if (fileCount >= maxEntries) {
        throw new CatalogAdoptError(
          "max-entries-exceeded",
          `the package has more than ${maxEntries} files`,
          childRel,
        );
      }
      await copyFile(childAbsolute, childRel, stats);
      fileCount += 1;
    }
    const now = await lstatEntry(absolute, rel);
    if (!now.isDirectory() || !isSameEntry(now, listed)) {
      throw changed(rel, "it was replaced by something else");
    }
  };

  const root = await lstatEntry(sourceReal, "");
  if (!root.isDirectory()) {
    throw new CatalogAdoptError("source-not-directory", `${sourceLexicalPath} is not a directory`);
  }
  await copyDirectory(sourceReal, "", 0, root);
  return { sourceReal, fileCount, totalBytes, skippedDirs: skippedDirs.sort() };
}

/** What an import is about to commit, or found already committed. */
export interface CommittedImport {
  skill: CatalogSkillDto;
  revision: CatalogRevisionDto;
  source: CatalogSourceDto;
  /** True when the content was found in a revision of the skill and none was added. */
  reusedRevision: boolean;
}

export interface ImportDirectoryOptions {
  sourceLexicalPath: string;
  boundaryRealDirs: readonly string[];
  context: Pick<AppContext, "configDir" | "catalogStagingDir">;
  db: CatalogDatabase;
  store: CatalogStore;
  objectStore: ObjectStore;
  os: SupportedOs;
  /** Adds a revision to this skill; without it a new skill is created. */
  skillId?: string;
  /** These two only apply to a new skill. */
  slug?: string;
  displayName?: string;
  note?: string;
  /** Defaults to `local-unmanaged`. */
  sourceKind?: CatalogSourceKind;
  /** Defaults to `local-trusted`. */
  trustState?: CatalogTrustState;
  maxBytes?: number;
  maxEntries?: number;
  now?: () => Date;
  /**
   * With `skillId`: use the newest revision that already has this content, and
   * leave the head alone, instead of adding one. A plain import of what is the
   * head already is refused as `duplicate-revision`.
   */
  reuseExistingRevision?: boolean;
  /**
   * With `skillId`: the revision of that skill which the content was edited from,
   * and so its only parent. The head moves along only if it is that revision. If
   * the same edit was captured before, that revision is used again; content that
   * was not edited at all is refused as `duplicate-revision`. On Windows, which has
   * no executable bit, files keep the one that they have in that revision.
   */
  editedFromRevisionId?: string;
  /** See `StageDirectoryOptions`; what was left out is named in the warnings. */
  skipRuntimeDirs?: boolean;
  /** Runs when the content is stored but nothing is committed; may refuse by throwing. */
  beforeCommit?: (stored: { sourceReal: string; treeDigest: string }) => Promise<void>;
  /** Runs last inside the transaction of the import, which fails if it throws. */
  withinTransaction?: (committed: CommittedImport) => void;
}

export interface ImportDirectoryResult
  extends CatalogImportResult, Pick<CommittedImport, "reusedRevision"> {}

/**
 * Captures a directory as an immutable revision. The source is never modified.
 *
 * Order is what makes this crash-safe: the files are staged, then all blobs
 * and the manifest are made durable, and only then does a single transaction
 * add the rows. Whatever fails before leaves at most orphans in the object
 * store, which fsck reports, and never a row without its content.
 *
 * Hold `withCatalogLock` around it.
 */
export async function importDirectoryToCatalog(
  opts: ImportDirectoryOptions,
): Promise<ImportDirectoryResult> {
  const { context, db, store, objectStore, os, skillId } = opts;
  const limits = {
    maxBytes: opts.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES,
    maxEntries: opts.maxEntries ?? DEFAULT_MAX_CATALOG_ENTRIES,
  };
  db.assertWritable();
  if (skillId !== undefined) {
    // Checked again in the transaction; here it saves storing useless blobs.
    requireActiveSkill(store, skillId);
  }

  const stagingPath = path.join(context.catalogStagingDir, randomUUID());
  await fs.mkdir(context.catalogStagingDir, { recursive: true });
  await fs.mkdir(stagingPath, { mode: 0o700 });
  try {
    await assertOutsideCatalog(opts.sourceLexicalPath, context.configDir, os);
    const { sourceReal, skippedDirs } = await stageDirectoryCopy(
      opts.sourceLexicalPath,
      stagingPath,
      {
        boundaryRealDirs: opts.boundaryRealDirs,
        os,
        ...limits,
        skipRuntimeDirs: opts.skipRuntimeDirs === true,
      },
    );
    const executablePaths = await inheritedExecutables(opts);
    const stored = await objectStore.storeDirectoryPackage(stagingPath, {
      ...limits,
      os,
      ...(executablePaths === null ? {} : { executablePaths }),
    });
    const fallbackName = opts.slug ?? path.basename(sourceReal);
    const entryName = await readEntryName(stagingPath, fallbackName);
    await opts.beforeCommit?.({ sourceReal, treeDigest: stored.treeDigest });

    const now = (opts.now?.() ?? new Date()).toISOString();
    const committed = db.transaction(() => {
      const result = commitImport(opts, stored, { sourceReal, entryName, now });
      opts.withinTransaction?.(result);
      return result;
    });
    return {
      skill: committed.skill,
      revision: committed.revision,
      source: committed.source,
      storedObjectCount: stored.storedObjectCount,
      reusedObjectCount: stored.reusedObjectCount,
      reusedRevision: committed.reusedRevision,
      warnings: [
        ...(skippedDirs.length === 0 ? [] : [`skipped-runtime-dirs:${skippedDirs.join(",")}`]),
        ...importWarnings(opts, stored, committed),
      ],
    };
  } finally {
    await fs.rm(stagingPath, { recursive: true, force: true });
  }
}

/**
 * The files that an edited revision had marked as executable, where the disk cannot
 * say so. Null when it can, or when nothing was edited. A manifest that cannot be
 * read fails the import: without it the bits would be lost without a trace.
 */
async function inheritedExecutables({
  os,
  store,
  objectStore,
  editedFromRevisionId,
}: ImportDirectoryOptions): Promise<ReadonlySet<string> | null> {
  const parent =
    os === "win32" && editedFromRevisionId !== undefined
      ? store.getRevision(editedFromRevisionId)
      : null;
  if (parent === null) {
    return null;
  }
  const { entries } = await objectStore.readManifest(parent.treeDigest);
  return new Set(entries.filter((entry) => entry.executable).map((entry) => entry.path));
}

/** Importing the Hub's own state would copy the catalog into itself. */
async function assertOutsideCatalog(
  sourceLexicalPath: string,
  configDir: string,
  os: SupportedOs,
): Promise<void> {
  const configReal = await fs.realpath(configDir).catch(() => configDir);
  // A source that cannot be resolved is reported by the copy itself.
  const sourceReal = await fs.realpath(sourceLexicalPath).catch(() => null);
  if (
    sourceReal !== null &&
    (isPathInside(configReal, sourceReal, os) || isPathInside(sourceReal, configReal, os))
  ) {
    throw new CatalogAdoptError(
      "source-overlaps-catalog",
      `${sourceLexicalPath} overlaps the Hub's own state directory`,
    );
  }
}

export function requireActiveSkill(store: CatalogStore, skillId: string): CatalogSkillDto {
  const skill = store.getSkill(skillId);
  if (skill === null) {
    throw new CatalogStoreError("skill-not-found", `no such skill: ${skillId}`);
  }
  if (skill.lifecycleState !== "active") {
    throw new CatalogStoreError(
      "skill-retired",
      `skill ${skillId} is retired and accepts no new revisions`,
    );
  }
  return skill;
}

/** Best effort: a package without usable frontmatter is still a package. */
async function readEntryName(stagingPath: string, fallbackName: string): Promise<string> {
  const fallback = stripControlChars(fallbackName) || FALLBACK_SLUG;
  try {
    const { content } = await readSkillMd(path.join(stagingPath, "SKILL.md"));
    return stripControlChars(parseSkillMd(content, fallback).name) || fallback;
  } catch {
    return fallback;
  }
}

/** Only called inside the transaction of the import. */
function commitImport(
  opts: ImportDirectoryOptions,
  stored: StoredPackage,
  { sourceReal, entryName, now }: { sourceReal: string; entryName: string; now: string },
): CommittedImport {
  const { store, editedFromRevisionId } = opts;
  const { treeDigest, riskFlags } = stored;

  const existing = opts.skillId === undefined ? null : requireActiveSkill(store, opts.skillId);
  if (
    existing !== null &&
    (opts.reuseExistingRevision === true || editedFromRevisionId !== undefined)
  ) {
    const revision = store
      .listRevisionsForSkill(existing.skillId)
      .find(
        (candidate) =>
          candidate.treeDigest === treeDigest &&
          (editedFromRevisionId === undefined ||
            (candidate.parentRevisionIds.length === 1 &&
              candidate.parentRevisionIds[0] === editedFromRevisionId)),
      );
    const source = revision?.sourceId ? store.getSource(revision.sourceId) : null;
    if (revision !== undefined && source !== null) {
      return { skill: existing, revision, source, reusedRevision: true };
    }
  }

  const headRevisionId = existing?.headRevisionId ?? null;
  const parentRevisionId = editedFromRevisionId ?? headRevisionId;
  const parent = parentRevisionId === null ? null : store.getRevision(parentRevisionId);
  if (existing !== null && parent?.treeDigest === treeDigest) {
    // The unique constraint misses this, because the parents would differ.
    throw new CatalogStoreError(
      "duplicate-revision",
      `the content is identical to the ${editedFromRevisionId === undefined ? "current" : "installed"} ` +
        `revision of skill ${existing.skillId}`,
    );
  }

  const skill =
    existing ??
    store.createSkill({
      skillId: randomUUID(),
      slug: sanitizeSlug(opts.slug ?? entryName),
      displayName: stripControlChars(opts.displayName ?? "") || entryName,
      now,
    });
  const { skillId } = skill;
  const source = store.createSource({
    sourceId: randomUUID(),
    kind: opts.sourceKind ?? "local-unmanaged",
    upstreamRef: null,
    localOrigin: sourceReal,
    trustState: opts.trustState ?? "local-trusted",
    now,
  });
  store.upsertObjectRefs(stored.objectRefs, now);
  const revision = store.insertRevision({
    revisionId: randomUUID(),
    skillId,
    parentRevisionIds: parentRevisionId === null ? [] : [parentRevisionId],
    treeDigest,
    manifestFormat: 1,
    skillMdHash: stored.skillMdHash,
    fileCount: stored.fileCount,
    totalBytes: stored.totalBytes,
    entryName,
    ...riskFlags,
    sourceId: source.sourceId,
    note: stripControlChars(opts.note ?? "", MAX_NOTE_CHARS) || null,
    createdAt: now,
  });
  if (parentRevisionId === headRevisionId) {
    // Otherwise the head has moved on, and an edit of an older revision stays beside it.
    store.setHeadRevision(skillId, revision.revisionId, now);
  }

  if (existing === null) {
    store.recordEvent({ eventType: "skill_created", skillId, detail: { slug: skill.slug }, now });
  }
  store.recordEvent({
    eventType: "revision_imported",
    skillId,
    revisionId: revision.revisionId,
    detail: {
      treeDigest,
      fileCount: revision.fileCount,
      totalBytes: revision.totalBytes,
      sourceId: source.sourceId,
      sourceKind: source.kind,
      ...riskFlags,
    },
    now,
  });
  return {
    skill: store.getSkill(skillId) ?? skill,
    revision,
    source,
    reusedRevision: false,
  };
}

const RISK_WARNINGS: Record<keyof PackageRiskFlags, string> = {
  hasScripts: "The package contains scripts; review them before trusting this skill.",
  hasHooks: "The package contains hooks, which may run without being asked to.",
  hasMcpConfig: "The package contains MCP configuration, which may start external servers.",
};

function importWarnings(
  opts: ImportDirectoryOptions,
  stored: StoredPackage,
  { skill }: CommittedImport,
): string[] {
  const warnings = (Object.keys(RISK_WARNINGS) as (keyof PackageRiskFlags)[])
    .filter((flag) => stored.riskFlags[flag])
    .map((flag) => RISK_WARNINGS[flag]);
  if (opts.skillId !== undefined) {
    if (opts.slug !== undefined || opts.displayName !== undefined) {
      warnings.push("The slug and display name of an existing skill were left unchanged.");
    }
    return warnings;
  }
  const twins = opts.store
    .listSkillSummaries()
    .filter(
      (other) =>
        other.skillId !== skill.skillId &&
        other.lifecycleState === "active" &&
        other.headRevision?.treeDigest === stored.treeDigest,
    );
  if (twins.length > 0) {
    warnings.push(
      `The same content is already the current revision of: ${twins
        .map((twin) => `${twin.slug} (${twin.skillId})`)
        .join(", ")}`,
    );
  }
  return warnings;
}

/** What a directory has to contain; without `entries` only the digest can tell. */
export type ExpectedContent = Pick<CatalogRevisionManifestDto, "treeDigest"> &
  Partial<Pick<CatalogRevisionManifestDto, "entries">>;

export interface VerifyDirectoryOptions {
  /** Whose rules the directory was written under; defaults to the running platform. */
  os?: SupportedOs;
  /** What the directory may contain besides, e.g. `CATALOG_VERIFICATION_DIGEST_EXCLUSIONS`. */
  exclusions: Pick<
    ComputeTreeDigestOptions,
    "excludedDirNames" | "excludedDirNamesAnyCase" | "excludedFileNames" | "excludedRootFileNames"
  >;
  boundaryRealDirs?: readonly string[];
}

export interface DirectoryVerification {
  /** Never true when the directory could not be read completely. */
  matches: boolean;
  /** What is there, for saying why it does not match. */
  live: TreeDigestResult;
}

/** The canonical text of a manifest as Windows sees it, which has no executable bit. */
function manifestWithoutModes(entries: readonly TreeDigestManifestEntry[]): string {
  return serializeTreeDigestManifest(entries.map((entry) => ({ ...entry, executable: false })));
}

/**
 * Whether a directory has exactly the content of a revision. The one comparison
 * behind extraction, drift checks, preflight, execution and rollback, so that
 * they cannot come to different verdicts about the same directory.
 *
 * Windows cannot store the executable bit of a revision from another system, so
 * there everything but that bit has to match: the same files with the same sizes
 * and digests. Everywhere else the bit is content like any other.
 */
export async function verifyDirectoryMatchesManifest(
  dirPath: string,
  manifest: ExpectedContent,
  opts: VerifyDirectoryOptions,
): Promise<DirectoryVerification> {
  const os = opts.os ?? toSupportedOs(process.platform);
  const live = await computeTreeDigest(dirPath, {
    ...opts.exclusions,
    os,
    ...(opts.boundaryRealDirs === undefined ? {} : { boundaryRealDirs: opts.boundaryRealDirs }),
  });
  const matches =
    live.complete &&
    live.digest !== null &&
    (live.digest === manifest.treeDigest ||
      (os === "win32" &&
        manifest.entries !== undefined &&
        manifestWithoutModes(live.entries) === manifestWithoutModes(manifest.entries)));
  return { matches, live };
}

/**
 * What `verifyDirectoryMatchesManifest` needs to know about a revision. Only
 * Windows has a use for the manifest. When it cannot be read, nothing says which
 * bits are missing, and only an identical digest is accepted.
 */
export async function loadExpectedContent(
  treeDigest: string,
  os: SupportedOs,
  manifests: Pick<ObjectStore, "readManifest"> | undefined,
): Promise<ExpectedContent> {
  const manifest =
    os === "win32" ? await manifests?.readManifest(treeDigest).catch(() => null) : null;
  return manifest?.treeDigest === treeDigest ? manifest : { treeDigest };
}

export interface ExtractSkillOptions {
  /** Decides executable bits and path semantics; defaults to the running platform. */
  os?: SupportedOs;
  maxBytes?: number;
  maxEntries?: number;
}

export interface ExtractedSkill {
  treeDigest: string;
  fileCount: number;
  totalBytes: number;
}

/**
 * Writes one revision out as an ordinary directory of independent copies.
 * Nothing in it links back into the object store, so editing the result can
 * never damage a revision.
 *
 * `destDir` must not exist, not even as a dangling link, while its parent
 * must. The result is digested again before this resolves; if anything fails,
 * what was created is removed, so `destDir` is either complete or absent.
 */
export async function extractSkillToDirectory(
  objectStore: ObjectStore,
  treeDigest: string,
  destDir: string,
  opts: ExtractSkillOptions = {},
): Promise<ExtractedSkill> {
  const os = opts.os ?? toSupportedOs(process.platform);
  const manifest = await objectStore.readManifest(treeDigest);
  const { entries } = manifest;
  const portability = checkPackagePortability(entries, opts);
  if (!portability.portable) {
    throw new CatalogAdoptError(
      "unportable-package",
      `the package cannot be written out safely: ${portability.issues
        .slice(0, 5)
        .map(({ message }) => message)
        .join("; ")}`,
      portability.issues[0]?.path ?? null,
    );
  }
  if (!path.isAbsolute(destDir)) {
    throw new CatalogAdoptError("destination-invalid", `not an absolute path: ${destDir}`);
  }
  try {
    // Exclusive: fails on anything that is already there, links included.
    await fs.mkdir(destDir);
  } catch (error) {
    const code = errnoOf(error);
    throw code === "EEXIST"
      ? new CatalogAdoptError("destination-exists", `something already exists at ${destDir}`)
      : new CatalogAdoptError("destination-invalid", `cannot create ${destDir} (${code})`, null, {
          cause: error,
        });
  }

  try {
    const createdDirs = new Set([path.resolve(destDir)]);
    for (const entry of entries) {
      const bytes = await objectStore.readObject(entry.digest, entry.sizeBytes);
      const filePath = path.join(destDir, ...entry.path.split("/"));
      const parentDir = path.dirname(filePath);
      await fs.mkdir(parentDir, { recursive: true });
      for (let dir = parentDir; !createdDirs.has(dir); dir = path.dirname(dir)) {
        createdDirs.add(dir);
      }
      const handle = await fs.open(
        filePath,
        "wx",
        entry.executable && os !== "win32" ? 0o755 : 0o644,
      );
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const { matches, live: written } = await verifyDirectoryMatchesManifest(destDir, manifest, {
      os,
      exclusions: CATALOG_DIGEST_EXCLUSIONS,
    });
    if (!matches) {
      throw new CatalogAdoptError(
        "digest-mismatch",
        `the extracted copy does not match ${treeDigest}: ${
          written.complete ? `it hashes to ${written.digest}` : written.incompleteReasons.join(", ")
        }`,
      );
    }
    // The files are durable already, but not yet their names.
    for (const dir of [...createdDirs, path.dirname(destDir)]) {
      await syncDirectory(dir);
    }
  } catch (error) {
    await fs.rm(destDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    treeDigest,
    fileCount: entries.length,
    totalBytes: entries.reduce((total, entry) => total + entry.sizeBytes, 0),
  };
}

/**
 * Removes staging directories that a crashed process left behind and returns
 * their names. Hold `withCatalogLock`; the age limit additionally spares
 * whatever is still being filled. A directory that cannot be removed is left
 * for the next time.
 */
export async function cleanupStaleStagingDirs(
  stagingDir: string,
  maxAgeMs = DEFAULT_STAGING_MAX_AGE_MS,
): Promise<string[]> {
  const removed: string[] = [];
  const names = await fs.readdir(stagingDir).catch(() => []);
  for (const name of names.sort()) {
    const entryPath = path.join(stagingDir, name);
    try {
      const stats = await fs.lstat(entryPath);
      if (stats.isDirectory() && Date.now() - stats.mtimeMs > maxAgeMs) {
        await fs.rm(entryPath, { recursive: true, force: true });
        removed.push(name);
      }
    } catch {
      // Gone already, or not removable right now.
    }
  }
  return removed;
}
