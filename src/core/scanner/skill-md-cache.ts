import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { SkillIssue } from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { safeOpenReadVerified, verifyPathWithinBoundaries } from "../storage/boundary.js";
import {
  MAX_SKILL_MD_BYTES,
  parseSkillMd,
  readSkillMd,
  type ParsedSkillMd,
  type SkillMdRead,
} from "./skill-md.js";

/** Parsed + hashed view of one SKILL.md, produced once per (size, mtime). */
export interface SkillMdRecord extends ParsedSkillMd {
  /** SHA-256 of the raw bytes (the full file, even beyond the read cap). */
  sha256: string;
  sizeBytes: number;
  /** True when the parsed text was cut at the read limit (plan §9.3). */
  contentTruncated: boolean;
}

interface CacheEntry extends SkillMdRecord {
  mtimeMs: number;
  /** File identity; absent in cache files written before it was tracked. */
  dev?: number;
  ino?: number;
}

export interface SkillMdReadOptions {
  /** Re-read and re-hash the bytes even when the cached metadata still matches. */
  verifyContent?: boolean;
  /** Same effect as `verifyContent`, for callers that distrust the cache itself. */
  bypassCache?: boolean;
  /**
   * Realpath'd directories the file must live inside. When supplied, a
   * SKILL.md leading anywhere else rejects with SkillMdBoundaryError, whether
   * or not the cache already knows it, and nothing of it is read.
   */
  boundaryRealDirs?: readonly string[];
  /** Path semantics of the boundary check; defaults to the running platform. */
  os?: SupportedOs;
}

/** A SKILL.md that resolves outside every approved directory. */
export class SkillMdBoundaryError extends Error {
  constructor(readonly skillMdPath: string) {
    super(`SKILL.md resolves outside every approved root: ${skillMdPath}`);
    this.name = "SkillMdBoundaryError";
  }
}

interface CacheFileShape {
  schemaVersion: 1;
  entries: Record<string, CacheEntry>;
}

const MAX_PERSISTED_ENTRIES = 50_000;

function isCacheEntry(value: unknown): value is CacheEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Partial<CacheEntry>;
  return (
    typeof entry.sha256 === "string" &&
    typeof entry.sizeBytes === "number" &&
    typeof entry.mtimeMs === "number" &&
    (entry.dev === undefined || typeof entry.dev === "number") &&
    (entry.ino === undefined || typeof entry.ino === "number") &&
    typeof entry.name === "string" &&
    typeof entry.frontmatterValid === "boolean" &&
    typeof entry.contentTruncated === "boolean" &&
    typeof entry.frontmatter === "object" &&
    entry.frontmatter !== null &&
    Array.isArray(entry.issues)
  );
}

/**
 * Hash-and-parse cache (plan §9.5): keyed by absolute SKILL.md path and
 * validated by size + mtime (plus file identity when recorded), so an
 * unchanged file is never re-read on rescan. The cache is a pure accelerator —
 * losing or corrupting it only costs time, so a broken cache file silently
 * resets to empty. Metadata cannot prove equal bytes: callers that need proof
 * pass `verifyContent`.
 */
export class SkillMdCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly touched = new Map<string, CacheEntry>();
  hits = 0;
  misses = 0;

  constructor(private readonly filePath: string | null = null) {}

  static async load(filePath: string): Promise<SkillMdCache> {
    const cache = new SkillMdCache(filePath);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      return cache;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CacheFileShape>;
      if (parsed.schemaVersion === 1 && typeof parsed.entries === "object") {
        for (const [key, value] of Object.entries(parsed.entries ?? {})) {
          if (isCacheEntry(value)) {
            cache.entries.set(key, value);
          }
        }
      }
    } catch {
      // Corrupt cache: start empty; the next save overwrites it.
    }
    return cache;
  }

  /**
   * Returns the parsed + hashed record for one SKILL.md, reading the file
   * only when (size, mtime) or the file identity changed since the cached
   * run, or when `opts` demands the actual bytes. Every actual read counts as
   * a miss and refreshes the cache entry.
   *
   * With `boundaryRealDirs` the live path is verified before the cache is
   * consulted, so a hit can never outlive the approval it was read under.
   */
  async read(
    skillMdPath: string,
    fallbackName: string,
    opts: SkillMdReadOptions = {},
  ): Promise<SkillMdRecord> {
    // The cache key is the file path, and the fallback name is that path's
    // directory basename, so a hit can never carry a stale fallback name.
    let verifiedPath: string;
    try {
      verifiedPath = await resolveVerified(skillMdPath, opts);
    } catch (error) {
      // Also drops what an unverified read may have cached for this path.
      this.entries.delete(skillMdPath);
      this.touched.delete(skillMdPath);
      throw error;
    }
    const stats = await fs.stat(verifiedPath);
    const cached = this.entries.get(skillMdPath);
    if (
      !opts.verifyContent &&
      !opts.bypassCache &&
      cached !== undefined &&
      cached.sizeBytes === stats.size &&
      cached.mtimeMs === stats.mtimeMs &&
      (cached.dev === undefined || cached.dev === stats.dev) &&
      (cached.ino === undefined || cached.ino === stats.ino)
    ) {
      // Entries from older cache files gain identity tracking on first hit.
      cached.dev ??= stats.dev;
      cached.ino ??= stats.ino;
      this.hits += 1;
      this.touched.set(skillMdPath, cached);
      return cached;
    }

    this.misses += 1;
    const { read, sha256 } = await readAndHash(skillMdPath, opts);
    const parsed = parseSkillMd(read.content, fallbackName);
    const issues: SkillIssue[] = [...parsed.issues];
    if (read.truncated) {
      issues.push({
        code: "oversized-file",
        severity: "info",
        message: `SKILL.md is larger than the read limit (${read.sizeBytes} bytes); content was cut`,
      });
    }
    const entry: CacheEntry = {
      ...parsed,
      issues,
      sha256,
      sizeBytes: read.sizeBytes,
      contentTruncated: read.truncated,
      mtimeMs: stats.mtimeMs,
      dev: stats.dev,
      ino: stats.ino,
    };
    this.entries.set(skillMdPath, entry);
    this.touched.set(skillMdPath, entry);
    return entry;
  }

  async save(): Promise<void> {
    if (this.filePath === null) {
      return;
    }
    // Entries touched by the latest scan win; older entries fill the rest.
    const merged = new Map<string, CacheEntry>(this.touched);
    for (const [key, value] of this.entries) {
      if (merged.size >= MAX_PERSISTED_ENTRIES) {
        break;
      }
      if (!merged.has(key)) {
        merged.set(key, value);
      }
    }
    const payload: CacheFileShape = { schemaVersion: 1, entries: Object.fromEntries(merged) };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, JSON.stringify(payload), "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}

type BoundaryOptions = Pick<SkillMdReadOptions, "boundaryRealDirs" | "os">;

function refusal(skillMdPath: string, reason: string): Error {
  return reason === "outside-boundary"
    ? new SkillMdBoundaryError(skillMdPath)
    : new Error(`SKILL.md could not be read (${reason}): ${skillMdPath}`);
}

/**
 * The scanner already decided that the lexical path belongs to a scan root;
 * what is left to check is where it leads.
 */
function boundarySetFor(skillMdPath: string, boundaryRealDirs: readonly string[]) {
  return { lexical: [skillMdPath], real: [...boundaryRealDirs] };
}

/** The path to stat: the verified real path, or the path itself without a boundary. */
async function resolveVerified(
  skillMdPath: string,
  { boundaryRealDirs, os = toSupportedOs(process.platform) }: BoundaryOptions,
): Promise<string> {
  if (boundaryRealDirs === undefined) {
    return skillMdPath;
  }
  const live = await verifyPathWithinBoundaries(
    skillMdPath,
    boundarySetFor(skillMdPath, boundaryRealDirs),
    os,
  );
  if (!live.allowed) {
    throw refusal(skillMdPath, live.reason);
  }
  return live.realPath;
}

async function readAndHash(
  skillMdPath: string,
  { boundaryRealDirs, os = toSupportedOs(process.platform) }: BoundaryOptions,
): Promise<{ read: SkillMdRead; sha256: string }> {
  if (boundaryRealDirs === undefined) {
    const read = await readSkillMd(skillMdPath);
    const sha256 = read.truncated
      ? await streamSha256(skillMdPath)
      : createHash("sha256").update(read.buffer).digest("hex");
    return { read, sha256 };
  }
  // Re-verified around the open itself: the path may have been swapped since.
  const read = await safeOpenReadVerified(
    skillMdPath,
    boundarySetFor(skillMdPath, boundaryRealDirs),
    os,
    { maxBytes: MAX_SKILL_MD_BYTES, hashContent: true },
  );
  if (!read.allowed) {
    throw refusal(skillMdPath, read.reason);
  }
  if (read.sha256 === undefined) {
    throw new Error("verified read returned no hash");
  }
  return { read, sha256: read.sha256 };
}

async function streamSha256(filePath: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}
